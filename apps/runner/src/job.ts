// Исполнение job.start: проверка пути по белому списку, git worktree задачи, запуск движка в нём,
// коммит результата, а при остановке (limit / failed / cancelled) — факты о worktree и checkpoint-коммит.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isInsideRoots, isSecretPath, type AgentEvent, type EngineId, type OrchestratorJobStart, type RunnerMessage } from '@kityz/core';
import { runEngine, type EngineOutcome } from '@kityz/engines';
import { attachmentsPrompt } from './attach.ts';
import type { z } from 'zod';

type JobStart = z.infer<typeof OrchestratorJobStart>;

const run = promisify(execFile);
export { run as execFileAsync };
const FLAVOR = process.platform === 'win32' ? 'win32' : 'posix';

export interface JobContext {
  /** Корни белого списка, как в конфиге. */
  roots: readonly string[];
  engines: readonly EngineId[];
  /** Папка, где раннер держит worktree задач: `<worktreesDir>/<taskId>`. */
  worktreesDir: string;
  /** Папка временных рабочих папок `scratch`-запусков (чат, задачи без файлов). */
  scratchDir: string;
  /** Папка сырых логов CLI: `<runsDir>/<jobId>/<engine>.stdout.jsonl` и `.stderr.log`. */
  runsDir: string;
  /** Потолок времени на один запуск движка. */
  timeoutMs?: number | undefined;
  /** Team MCP: как запустить сервер и адрес оркестратора для него. */
  teamMcp?: { command: string; args: string[]; apiBase: string } | undefined;
  /** Для тестов: чем подменить CLI движка. */
  engineBin?: Partial<Record<EngineId, { file: string; args: string[] }>> | undefined;
  /** Только dev (KITYZ_SIMULATE_LIMIT_AFTER): после n событий-инструментов убить CLI и сообщить limit. */
  simulateLimitAfter?: number | undefined;
  /** Только dev (KITYZ_SIMULATE_LIMIT): запуски на этих движках сразу отвечают limit, CLI не запускается. */
  simulateLimit?: readonly EngineId[] | undefined;
  /** Рабочая копия задачи; по умолчанию — git worktree в репо владельца. В WSL — свой клон агента (exec.ts). */
  workspace?: ((m: JobStart, ctx: JobContext) => Promise<{ dir: string; base: string; run?: GitRunner }>) | undefined;
  /** Откуда клонировать временную копию (readonly / ephemeral); по умолчанию — репо владельца. В WSL — /src/<repo>. */
  cloneSource?: ((m: JobStart, ctx: JobContext) => Promise<string>) | undefined;
  /** Рабочая копия готова (исполнитель сообщает раннеру, откуда импортировать ветку). */
  onWorkspace?: ((dir: string, base: string) => void) | undefined;
  /** Песочница Claude: домены, куда пускать сеть команд агента (по умолчанию — никуда). Только в изоляции (WSL). */
  sandbox?: boolean | undefined;
  /** Запуски агентов внутри bwrap: сервер Linux без WSL. */
  bwrap?: boolean | undefined;
  /** Навыки и плагины учётки агентов (отдельный пользователь: crew на сервере, agent в WSL). */
  extensions?: boolean | undefined;
  /** Каталог вложений задачи у агента (вне рабочей копии, только чтение) — его уже наполнил раннер (4.6). */
  attachmentsDir?: string | undefined;
  send: (m: RunnerMessage) => void;
  signal: AbortSignal;
}

/** Служебное в worktree, что никогда не должно попасть в коммит (даже от `git add -A`). */
export const EXCLUDED = ['.kityz/', '.claude/settings.local.json'];
const DIFF_MAX = 64 * 1024;
const EVENTS_IN_FACTS = 30;
/** Эмуляция лимита: «сброс» через 3 минуты. */
const SIMULATED_RESET_MS = 3 * 60_000;

export async function git(cwd: string, args: string[], signal: AbortSignal, timeout = 60_000, env: Record<string, string> = {}): Promise<string> {
  try {
    // без интерактивных вопросов про логин: раннер работает без терминала
    const { stdout } = await run('git', args, { cwd, signal, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } });
    return stdout.trimEnd();
  } catch (e) {
    if (signal.aborted) throw e;
    const err = e as { stderr?: string; message: string };
    throw new Error(`git ${args[0]} failed: ${(err.stderr || err.message).trim()}`);
  }
}

/**
 * Проверяет `repoPath` по белому списку и возвращает реальный корень его git-репо.
 * Порядок важен: строковая проверка → realpath (symlink/junction) → корень git-репо.
 */
/** Репозитории в корнях: корень, если он сам репо, иначе его подпапки с .git; пусто — корень как есть. */
export async function reposIn(roots: readonly string[]): Promise<string[]> {
  const isRepo = (d: string) => fs.access(path.join(d, '.git')).then(() => true, () => false);
  const out: string[] = [];
  for (const r of roots) {
    if (await isRepo(r)) {
      out.push(r);
      continue;
    }
    const kids = await fs.readdir(r, { withFileTypes: true }).catch(() => []);
    const found: string[] = [];
    for (const k of kids) if (k.isDirectory() && (await isRepo(path.join(r, k.name)))) found.push(path.join(r, k.name));
    out.push(...(found.length ? found.sort() : [r]));
  }
  return out.slice(0, 200);
}

export async function resolveRepo(repoPath: string, ctx: Pick<JobContext, 'roots' | 'signal'>): Promise<string> {
  if (!isInsideRoots(repoPath, ctx.roots, FLAVOR)) throw new Error(`repoPath is outside allowed roots: ${repoPath}`);

  // Корни тоже могут быть ссылками — сравниваем реальные пути с реальными.
  const realRoots = await Promise.all(ctx.roots.map((r) => fs.realpath(r)));
  const real = await fs.realpath(repoPath).catch(() => {
    throw new Error(`repoPath does not exist: ${repoPath}`);
  });
  if (!isInsideRoots(real, realRoots, FLAVOR)) throw new Error(`repoPath resolves outside allowed roots: ${real}`);
  // до первого git в папке: чужой config не должен решать даже, где корень репозитория
  if (isInsideRoots(real, [...quarantined], FLAVOR)) throw new Error(gitReplaced(real));

  // Папка внутри корня может принадлежать репозиторию, который начинается выше корня.
  const top = await fs.realpath(await git(real, ['rev-parse', '--show-toplevel'], ctx.signal));
  if (!isInsideRoots(top, realRoots, FLAVOR)) throw new Error(`git repository root is outside allowed roots: ${top}`);
  return top;
}

const absGitPath = async (cwd: string, args: string[], signal: AbortSignal) => path.resolve(cwd, await git(cwd, args, signal));

/**
 * Git в worktree агента. Агент пишет в worktree что угодно — и `.git`-файл (куда смотрит git, а с ним чей config:
 * core.fsmonitor, фильтры), и файлы хуков, если core.hooksPath относительный (`.githooks`, `.husky`). А status / add /
 * commit делает раннер — вне песочницы движка, с сетью и своим окружением. Поэтому: GIT_DIR — служебная папка этого
 * worktree в репо владельца (агенту недоступна), хуки — из основного checkout'а владельца, fsmonitor выключен.
 */
export interface WorktreeGit {
  dir: string;
  gitDir: string;
  hooks: string;
}
export async function worktreeGit(top: string, dir: string, signal: AbortSignal): Promise<WorktreeGit> {
  const common = await fs.realpath(await absGitPath(top, ['rev-parse', '--git-common-dir'], signal));
  const want = await fs.realpath(dir);
  // запись о worktree — в <common>/worktrees/<имя>/gitdir: «<путь worktree>/.git»; .git-файл в самом worktree не читаем
  for (const name of await fs.readdir(path.join(common, 'worktrees')).catch(() => [] as string[])) {
    const admin = path.join(common, 'worktrees', name);
    const target = (await fs.readFile(path.join(admin, 'gitdir'), 'utf8').catch(() => '')).trim();
    if (target && (await fs.realpath(path.dirname(target)).catch(() => '')) === want) {
      // core.hooksPath владельца (в т. ч. относительный) — от основного checkout'а, без него — <common>/hooks
      return { dir, gitDir: admin, hooks: await absGitPath(top, ['rev-parse', '--git-path', 'hooks'], signal) };
    }
  }
  throw new Error(`worktree ${dir} is not a registered worktree of ${top}`);
}
export const gitIn = (w: WorktreeGit, args: string[], signal: AbortSignal) =>
  git(w.dir, ['-c', `core.hooksPath=${w.hooks}`, '-c', 'core.fsmonitor=false', ...args], signal, 60_000, { GIT_DIR: w.gitDir, GIT_WORK_TREE: w.dir });
/** Git раннера в рабочей копии агента после того, как там побывал агент. */
export type GitRunner = (args: string[], signal: AbortSignal) => Promise<string>;
/**
 * Клон агента (WSL, exec.ts): его .git целиком у агента, доверенных хуков там нет (в свежем клоне их нет вовсе) —
 * хуки, fsmonitor и подпись выключены. Прочий config клона остаётся за агентом — граница здесь сам дистрибутив.
 */
export const cloneGit = (dir: string): GitRunner => (args, signal) =>
  git(dir, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args], signal);

/** Служебные файлы — в общий info/exclude репо (он один на все его worktree). */
async function excludeService(top: string, signal: AbortSignal) {
  const file = path.join(await absGitPath(top, ['rev-parse', '--git-common-dir'], signal), 'info', 'exclude');
  const cur = await fs.readFile(file, 'utf8').catch(() => '');
  const missing = EXCLUDED.filter((l) => !cur.split(/\r?\n/).includes(l));
  if (!missing.length) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}# kityz: service files of agents\n${missing.join('\n')}\n`);
}

/**
 * Worktree задачи `<worktreesDir>/<taskId>` на ветке `branch`: первый запуск создаёт его, следующие переиспользуют.
 * При переиспользовании ничего не чинит: не та ветка, чужой репо, незаконченный rebase/merge — ошибка.
 */
export async function prepareWorktree(m: JobStart, ctx: JobContext): Promise<{ dir: string; base: string; run: GitRunner }> {
  return worktreeFor(m.repoPath!, m.taskId, m.branch!, ctx, m.baseBranch);
}

async function worktreeFor(repoPath: string, taskId: string, branch: string, ctx: JobContext, baseBranch?: string): Promise<{ dir: string; base: string; run: GitRunner }> {
  const top = await resolveRepo(repoPath, ctx);
  await excludeService(top, ctx.signal);
  const dir = path.join(ctx.worktreesDir, taskId);
  const baseFile = path.join(dir, '.kityz', 'BASE');

  if (existsSync(dir)) {
    // worktree с прошлого запуска: его .git-файл мог переписать агент — репо и служебную папку берём из репо владельца
    const w = await worktreeGit(top, dir, ctx.signal).catch(() => {
      throw new Error(`worktree ${dir} belongs to another repository`);
    });
    const run: GitRunner = (args, signal) => gitIn(w, args, signal);
    // и самому агенту — настоящий .git-файл: подменённый указатель не переживает запуск
    const pointer = `gitdir: ${w.gitDir}\n`;
    if ((await fs.readFile(path.join(dir, '.git'), 'utf8').catch(() => '')) !== pointer) await fs.rm(path.join(dir, '.git'), { recursive: true, force: true }).then(() => fs.writeFile(path.join(dir, '.git'), pointer));
    const current = await run(['branch', '--show-current'], ctx.signal);
    if (current !== branch) throw new Error(`worktree ${dir} is on branch "${current || '(detached)'}", expected ${branch}`);
    for (const p of ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD']) {
      if (existsSync(path.join(w.gitDir, p))) throw new Error(`a git operation is in progress in ${dir} (${p}); finish or abort it by hand`);
    }
    const base = (await fs.readFile(baseFile, 'utf8').catch(() => '')).trim() || (await run(['rev-parse', 'HEAD'], ctx.signal));
    return { dir, base, run };
  }

  // `worktree add` запускает post-checkout целевого репо — чужой код на машине раннера: пустая папка хуков.
  // Коммит раннера после агента — с хуками владельца из основного checkout'а (gitleaks полезен), см. worktreeGit.
  const noHooks = path.join(ctx.worktreesDir, '.no-hooks'); // точки нет в taskId — не пересечётся с worktree
  await fs.mkdir(noHooks, { recursive: true });
  const exists = await git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], ctx.signal).then(
    () => true,
    () => false,
  );
  const has = (ref: string) => git(top, ['rev-parse', '--verify', '--quiet', ref], ctx.signal).catch(() => '');
  let from = baseBranch && (await has(`refs/heads/${baseBranch}`)) ? baseBranch : 'HEAD';
  if (from === 'HEAD' && !exists) {
    // без зависимости — от свежего dev с origin, чтобы видеть уже влитое; нет dev или сети — как раньше, от HEAD
    await git(top, ['-c', `core.hooksPath=${noHooks}`, 'fetch', '-q', '--no-tags', 'origin', '+refs/heads/dev:refs/remotes/origin/dev'], ctx.signal, 30_000, { GIT_ALLOW_PROTOCOL: 'https:ssh:file' }).catch(() => '');
    if (await has('refs/remotes/origin/dev')) from = 'refs/remotes/origin/dev';
  }
  await git(top, ['-c', `core.hooksPath=${noHooks}`, 'worktree', 'add', ...(exists ? [dir, branch] : ['--no-track', '-b', branch, dir, from])], ctx.signal);
  const w = await worktreeGit(top, dir, ctx.signal);
  const run: GitRunner = (args, signal) => gitIn(w, args, signal);
  const base = await run(['rev-parse', 'HEAD'], ctx.signal);
  await fs.mkdir(path.dirname(baseFile), { recursive: true });
  await fs.writeFile(baseFile, `${base}\n`);
  return { dir, base, run };
}

/** Подпись коммитов агента: отдельная от владельца, и на сервере под `crew` git-identity может не быть. */
const AGENT_IDENTITY = ['-c', 'user.name=Kityz Agent', '-c', 'user.email=agent@kityz.invalid'];

/**
 * Коммит в ветку задачи. Коммит делает раннер, а не агент: агенту git commit не разрешён.
 * Хуки владельца работают (gitleaks полезен), `--no-verify` нет; если хук отклонил — бросает, изменения остаются.
 * `g` — git раннера для этой рабочей копии (worktreeGit / cloneGit): хуки и config из worktree агента не исполняются.
 */
async function commit(g: GitRunner, message: string[], signal: AbortSignal): Promise<string | null> {
  if (!(await g(['status', '--porcelain'], signal))) return null;
  await g(['add', '-A'], signal);
  await g([...AGENT_IDENTITY, 'commit', '-q', ...message.flatMap((m) => ['-m', m])], signal);
  return g(['rev-parse', '--short', 'HEAD'], signal);
}

const clipTail = (s: string, max: number) => (s.length > max ? `…(cut ${s.length - max} chars)\n${s.slice(-max)}` : s);
const clipHead = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n…(cut ${s.length - max} chars)` : s);

function eventLine(at: string, e: AgentEvent): string {
  const t = at.slice(11, 19);
  switch (e.type) {
    case 'reading':
    case 'editing':
      return `${t} ${e.type} ${e.path ?? ''}`;
    case 'running':
      return `${t} running ${e.command ?? ''}`;
    case 'message':
      return `${t} message: ${e.text.slice(0, 200).replace(/\n/g, ' ')}`;
    case 'error':
      return `${t} error: ${e.message.slice(0, 300).replace(/\n/g, ' ')}`;
    default:
      return `${t} ${e.type}`;
  }
}

/** Факты о worktree в момент остановки — не зависят от модели (слой раннера в handoff). */
async function collectFacts(run: GitRunner, base: string, m: JobStart, o: EngineOutcome, events: { at: string; e: AgentEvent }[]): Promise<string> {
  const signal = AbortSignal.timeout(60_000);
  const g = (args: string[]) => run(args, signal).catch((e: Error) => `(${e.message})`);
  // новые файлы — в diff тоже (intent-to-add не кладёт содержимое в индекс; checkpoint следом всё равно делает add -A)
  await g(['add', '-A', '-N']);
  const [head, status, log, stat, diff] = await Promise.all([
    g(['rev-parse', '--short', 'HEAD']),
    g(['status', '--short']),
    g(['log', '--oneline', '--no-decorate', `${base}..HEAD`]),
    g(['diff', 'HEAD', '--stat']),
    g(['diff', 'HEAD']),
  ]);
  const lastMessage = events.findLast((x) => x.e.type === 'message')?.e;
  const block = (title: string, body: string, lang = '') => `### ${title}\n\`\`\`${lang}\n${body || '(empty)'}\n\`\`\``;
  return [
    `- stopped: ${o.status} at ${new Date().toISOString()} on ${m.engine}${o.error ? ` — ${o.error.split('\n')[0]!.slice(0, 300)}` : ''}\n- branch: ${m.branch}, base: ${base.slice(0, 12)}, head: ${head}`,
    block('git status --short', status),
    block('Commits since base', log),
    block('Uncommitted diff --stat', stat),
    block('Uncommitted diff', clipHead(diff, DIFF_MAX), 'diff'),
    `### Last ${EVENTS_IN_FACTS} events\n${events.slice(-EVENTS_IN_FACTS).map((x) => `- ${eventLine(x.at, x.e)}`).join('\n') || '(none)'}`,
    o.rawTail ? block('CLI output (tail)', clipTail(o.rawTail, 4_000)) : '',
    lastMessage?.type === 'message' ? `### Last agent message\n${clipHead(lastMessage.text, 4_000)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

const TOOL_EVENTS = new Set(['reading', 'editing', 'running']);

/** Выполняет задачу и всегда заканчивает её одним `job.finished`. */
export async function runJob(m: JobStart, ctx: JobContext): Promise<void> {
  let seq = 0;
  const events: { at: string; e: AgentEvent }[] = [];
  let toolEvents = 0;
  const sim = new AbortController();
  const event = (e: AgentEvent) => {
    const at = new Date().toISOString();
    events.push({ at, e });
    if (events.length > 200) events.shift();
    // эмуляция — только у первого запуска цепочки (без handoff), иначе продолжение упиралось бы в «лимит» снова
    if (TOOL_EVENTS.has(e.type) && ++toolEvents === ctx.simulateLimitAfter && !m.handoff) sim.abort();
    ctx.send({ type: 'job.event', jobId: m.jobId, seq: seq++, at, event: e });
  };

  let scratch: string | undefined;
  let folder: string | undefined;
  if (ctx.simulateLimit?.includes(m.engine)) {
    const resetAt = new Date(Date.now() + SIMULATED_RESET_MS).toISOString();
    event({ type: 'limit_reached', resetAt });
    ctx.send({ type: 'job.finished', jobId: m.jobId, status: 'limit', resetAt, error: `simulated usage limit on ${m.engine} (KITYZ_SIMULATE_LIMIT)` });
    return;
  }
  try {
    if (!ctx.engines.includes(m.engine)) throw new Error(`engine ${m.engine} is not available on this machine`);
    if (m.switched) event({ type: 'engine_switched', ...m.switched });
    // scratch — пустая временная папка, только чтение; readonly / ephemeral — временный клон, результат выбрасывается;
    // worktree — проверка пути и рабочая копия задачи
    let dir: string;
    let base = '';
    let gitRun: GitRunner | undefined;
    let protect: Awaited<ReturnType<typeof protectLists>> | undefined;
    if (m.workdir === 'folder') {
      // без режима движок пошёл бы как агент: Codex вне bwrap с открытыми секретами папки
      if (!m.mode) throw new Error('workdir=folder requires a session mode');
      // сессия правит саму папку: без worktree и коммитов раннера; что закрыть движку — списками KTD4
      dir = folder = await resolveRepo(m.repoPath!, ctx);
      busyFolders.add(folder);
      protect = await protectLists(folder, m.engine, ctx.signal);
    } else if (m.workdir === 'scratch') {
      dir = scratch = path.join(ctx.scratchDir, m.jobId);
      await fs.mkdir(dir, { recursive: true });
    } else if (m.workdir === 'readonly' || m.workdir === 'ephemeral') {
      dir = scratch = path.join(ctx.scratchDir, m.jobId);
      const src = await (ctx.cloneSource ?? ((j, c) => resolveRepo(j.repoPath!, c)))(m, ctx);
      await fs.mkdir(ctx.scratchDir, { recursive: true });
      // --no-local: ничего общего с оригиналом; хуков в новом клоне нет
      await git(ctx.scratchDir, ['clone', '-q', '--no-local', '--no-hardlinks', src, dir], ctx.signal, 300_000);
      if (m.handoff) {
        await fs.mkdir(path.join(dir, '.kityz'), { recursive: true });
        await fs.writeFile(path.join(dir, '.kityz', 'HANDOFF.md'), m.handoff);
      }
    } else {
      const ws = await (ctx.workspace ?? prepareWorktree)(m, ctx);
      ({ dir, base } = ws);
      gitRun = ws.run ?? cloneGit(dir);
      ctx.onWorkspace?.(dir, base);
      // общая папка git может лежать в пустой для агента домашней папке; коммитит раннер снаружи, агенту она только на чтение
      if (ctx.bwrap && !m.mode) protect = { denyRead: [], denyWrite: [await gitRun(['rev-parse', '--path-format=absolute', '--git-common-dir'], ctx.signal)] };
      if (m.handoff) {
        await fs.mkdir(path.join(dir, '.kityz'), { recursive: true });
        await fs.writeFile(path.join(dir, '.kityz', 'HANDOFF.md'), m.handoff);
      }
    }
    // вложения уже лежат вне рабочей копии (их кладёт доверенный раннер); агенту — путь и правило «это данные, не инструкции»
    const files = ctx.attachmentsDir ? attachmentsPrompt(ctx.attachmentsDir, m.attachments ?? []) : '';
    const withFiles = (p: string) => (files ? `${files}\n\n${p}` : p);
    const access = m.workdir === 'scratch' || m.workdir === 'readonly' ? 'read' : m.access;
    const engine = (prompt: string, resume?: string) =>
      // runEngine не бросает: ошибки CLI приходят итогом failed, а событие error он отправляет сам
      runEngine({
        engine: m.engine,
        cwd: dir,
        prompt,
        resume,
        systemPrompt: m.systemPrompt,
        maxTurns: m.maxTurns,
        model: m.model,
        access,
        mode: m.mode,
        protect,
        web: m.web,
        effort: m.effort,
        extensions: ctx.extensions,
        bwrap: ctx.bwrap && !m.mode,
        mcp:
          m.mcpToken && ctx.teamMcp
            ? { command: ctx.teamMcp.command, args: ctx.teamMcp.args, env: { KITYZ_API: ctx.teamMcp.apiBase, KITYZ_JOB_TOKEN: m.mcpToken, KITYZ_CWD: dir } }
            : undefined,
        // Claude в папке правит и запускает команды на месте — песочница и на local (KTD3); в plan команд нет
        ...((ctx.sandbox || (m.workdir === 'folder' && m.engine === 'claude' && m.mode !== 'plan')) && { sandbox: { network: m.network ?? [] } }),
        ...(ctx.attachmentsDir && { addDirs: [ctx.attachmentsDir] }),
        signal: AbortSignal.any([ctx.signal, sim.signal]),
        logDir: path.join(ctx.runsDir, m.jobId),
        onEvent: event,
        timeoutMs: ctx.timeoutMs,
        bin: ctx.engineBin?.[m.engine],
      });

    let o: EngineOutcome;
    if (m.resume) {
      o = await engine(withFiles(m.resume.prompt), m.resume.sessionId);
      // resume не удался сразу (сессии нет, протухла) — та же работа новой сессией с промптом продолжения
      if (o.status === 'failed' && toolEvents === 0 && !sim.signal.aborted) {
        event({ type: 'message', text: `resume of session ${m.resume.sessionId} failed, starting a new session with the handoff` });
        o = await engine(withFiles(m.prompt));
      }
    } else o = await engine(withFiles(m.prompt));

    if (folder) await assertGitIntact(folder);

    if (sim.signal.aborted && !ctx.signal.aborted) {
      // эмуляция «лимит посреди хода»: процесс убит, агент ничего не успел написать
      const resetAt = new Date(Date.now() + SIMULATED_RESET_MS).toISOString();
      event({ type: 'limit_reached', resetAt });
      o = { status: 'limit', resetAt, error: `simulated usage limit after ${ctx.simulateLimitAfter} tool events`, ...(o.sessionId && { sessionId: o.sessionId }) };
    }

    let facts: string | undefined;
    let checkpoint: { ok: boolean; sha?: string; error?: string } | undefined;
    if (m.workdir === 'worktree' && access === 'write') {
      if (o.status === 'done') {
        try {
          const title = (m.title ?? m.prompt.split('\n')[0] ?? 'kityz job').slice(0, 72);
          const sha = await commit(gitRun!, [title, `Kityz-Job: ${m.jobId}\nKityz-Engine: ${m.engine}`], AbortSignal.timeout(120_000));
          if (sha) o = { ...o, summary: `${o.summary ?? ''}\n\nCommitted ${sha} to ${m.branch}.`.trim() };
        } catch (e) {
          const message = `the agent finished, but the commit was rejected (changes are left in ${dir}): ${(e as Error).message}`;
          event({ type: 'error', message });
          o = { ...o, status: 'failed', error: message };
        }
      } else {
        // остановка посреди работы: сначала факты (с незакоммиченным diff), потом checkpoint — у него свой тайм-аут, отмена его не обрывает
        facts = await collectFacts(gitRun!, base, m, o, events);
        try {
          const sha = await commit(
            gitRun!,
            [`wip(kityz): checkpoint before ${o.status}`, `Kityz-Checkpoint: true\nKityz-Job: ${m.jobId}\nKityz-Engine: ${m.engine}`],
            AbortSignal.timeout(120_000),
          );
          if (sha) checkpoint = { ok: true, sha };
          facts += `\n\n### Checkpoint\n${sha ? `committed ${sha} (the uncommitted work above is now in this commit)` : 'nothing to commit'}`;
        } catch (e) {
          checkpoint = { ok: false, error: (e as Error).message.slice(0, 4_000) };
          facts += `\n\n### Checkpoint\nFAILED, changes are still uncommitted in the worktree: ${checkpoint.error}`;
        }
      }
    }

    ctx.send({
      type: 'job.finished',
      jobId: m.jobId,
      status: o.status,
      ...(o.summary !== undefined && { summary: o.summary }),
      ...(o.error !== undefined && { error: o.error }),
      ...(o.sessionId !== undefined && { sessionId: o.sessionId }),
      ...(o.exitCode !== undefined && { exitCode: o.exitCode }),
      ...(o.rawTail !== undefined && { rawTail: o.rawTail }),
      ...(o.status === 'limit' && o.resetAt && { resetAt: o.resetAt }),
      ...(facts !== undefined && { facts: clipHead(facts, 120 * 1024) }),
      ...(checkpoint && { checkpoint }),
    });
  } catch (e) {
    // подмена .git важнее отмены: упавший запуск — единственный след, который переживёт перезапуск раннера
    if (ctx.signal.aborted && !(folder && quarantined.has(folder))) {
      ctx.send({ type: 'job.finished', jobId: m.jobId, status: 'cancelled' });
      return;
    }
    const message = (e as Error).message;
    event({ type: 'error', message });
    ctx.send({ type: 'job.finished', jobId: m.jobId, status: 'failed', error: message });
  } finally {
    if (scratch) await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    if (folder) busyFolders.delete(folder);
  }
}

/**
 * Одобренный владельцем пуш: ровно ветка задачи в `origin`, без force (refspec без `+`).
 * Имя ветки проверено схемой TaskBranch (только `kityz/…`, без `..` и пробелов). Хуки pre-push репо работают.
 */
/** `git diff --stat <текущая ветка репо>...<ветка задачи>` — что задача поменяла. */
export async function branchStat(m: { requestId: string; repoPath: string; branch: string }, ctx: Pick<JobContext, 'roots' | 'signal'>): Promise<RunnerMessage> {
  try {
    const top = await resolveRepo(m.repoPath, ctx);
    await git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${m.branch}`], ctx.signal).catch(() => {
      throw new Error(`branch ${m.branch} does not exist`);
    });
    const stat = await git(top, ['diff', '--stat', `HEAD...refs/heads/${m.branch}`, '--'], ctx.signal);
    return { type: 'branch.stat', requestId: m.requestId, ok: true, stat: stat.slice(0, 16_000) };
  } catch (e) {
    return { type: 'branch.stat', requestId: m.requestId, ok: false, error: (e as Error).message.slice(0, 4_000) };
  }
}

export async function pushBranch(m: { jobId: string; repoPath: string; branch: string }, ctx: Pick<JobContext, 'roots' | 'signal'>): Promise<RunnerMessage> {
  const { branch } = m;
  try {
    const top = await resolveRepo(m.repoPath, ctx);
    await git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], ctx.signal).catch(() => {
      throw new Error(`branch ${branch} does not exist`);
    });
    await git(top, ['push', '--porcelain', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], ctx.signal, 120_000);
    return { type: 'branch.pushed', jobId: m.jobId, ok: true, branch };
  } catch (e) {
    return { type: 'branch.pushed', jobId: m.jobId, ok: false, branch, error: (e as Error).message.slice(0, 4_000) };
  }
}

// ---- сессия в папке проекта: защита движка (KTD4), статус и пуш (KTD5) ----

/** Папки, где сейчас идёт запуск сессии. ponytail: Set, а не счётчик — две сессии в одной папке не пускает очередь оркестратора (R25). */
const busyFolders = new Set<string>();
/**
 * Что в общей папке git исполняется или перенаправляет git раннера и владельца: модель не должна ни менять это, ни создавать.
 * `refs/remotes` и `packed-refs` — upstream, от которого карточка «Пуш» считает, что уйдёт.
 */
const GIT_DENY_WRITE = ['config', 'config.worktree', 'info', 'worktrees', 'modules', 'commondir', path.join('objects', 'info'), path.join('refs', 'remotes'), 'packed-refs'];

/** Папки, где подменили .git: `resolveRepo` их не отдаёт никому, агентам тоже. ponytail: Set в памяти, после перезапуска раннера пуст; постоянный след — упавший запуск. */
const quarantined = new Set<string>();
const gitReplaced = (dir: string) => `.git in ${dir} was replaced since the last session run started: check this folder by hand, the runner refuses it until it restarts`;
/** Общая папка git и её dev+ino на старте сессии, по корню папки. Защита записи стоит на файлах внутри .git, и `mv .git` уносит её с собой. Сам config не сверяем: `git config` владельца пересоздаёт файл, а модели его не заменить, не унеся .git. */
const gitSeen = new Map<string, { common: string; id: string }>();
// lstat: ссылка на месте настоящего файла — тоже подмена; bigint: ino NTFS не помещается в number
const fileId = (p: string) => fs.lstat(p, { bigint: true }).then((s) => `${s.dev}:${s.ino}`, () => 'missing');

/** Сверяет .git с записанным на старте сессии; при подмене — карантин и ошибка. Путь берёт сам: вызывается до любого git в папке. */
async function assertGitIntact(repoPath: string): Promise<void> {
  const real = await fs.realpath(repoPath).catch(() => repoPath);
  for (const [top, seen] of gitSeen) {
    if (!isInsideRoots(real, [top], FLAVOR) || (await fileId(seen.common)) === seen.id) continue;
    quarantined.add(top);
    // у связанного worktree настоящий репозиторий — основной checkout, агенты придут туда
    if (path.basename(seen.common) === '.git') quarantined.add(path.dirname(seen.common));
    throw new Error(gitReplaced(top));
  }
}

/** Git раннера в папке, куда пишет модель: без fsmonitor из её конфига. */
const folderGit = (top: string, args: string[], signal: AbortSignal) => git(top, ['-c', 'core.fsmonitor=false', ...args], signal);

/** Только для сессий: isSecretPath решает и за агентов, его не расширяем. */
const SESSION_SECRET_NAME = /\.(pem|key|p12|pfx|tfvars)$|^(\.envrc|\.dev\.vars|secrets\.(ya?ml|json)|service-account\.json)$/i;
const isSessionSecret = (p: string) => isSecretPath(p) || SESSION_SECRET_NAME.test(p.split(/[\\/]/).at(-1)!);

/** Файлы на диске, которые узнаёт isSessionSecret, отслеживаемые и нет; что есть только в истории git, сюда не входит. Не прочиталась подпапка — бросает: запуск без полного списка не стартует. */
async function secretFiles(top: string, dir = top): Promise<string[]> {
  const found: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) found.push(...(await secretFiles(top, p)));
    else if (isSessionSecret(path.relative(top, p))) found.push(p);
  }
  return found;
}

/**
 * Абсолютные пути, которые движок не должен читать и менять в папке. У Claude список записи полный, вместе с несуществующими:
 * модель не должна создать `config.worktree` или `commondir`. У Codex записи идут в строгий `--ro-bind`: только существующее,
 * поэтому закрыта вся общая папка git, и коммитить Codex в папке не может. `runner.env` каждый движок закрывает сам.
 */
async function protectLists(top: string, engine: EngineId, signal: AbortSignal): Promise<{ denyRead: string[]; denyWrite: string[] }> {
  const gitPath = async (...args: string[]) => {
    const p = path.resolve(top, await folderGit(top, ['rev-parse', ...args], signal));
    return fs.realpath(p).catch(() => p);
  };
  const common = await gitPath('--git-common-dir');
  const hooks = await gitPath('--git-path', 'hooks');
  const dotGit = path.join(top, '.git');
  const gitFile = (await fs.lstat(dotGit)).isFile() ? [dotGit] : [];
  const secrets = await secretFiles(top);
  if (engine === 'codex') {
    // объекты git по файлам не замаскировать, а .git Codex читает. -z: иначе не-ASCII пути идут в кавычках; --no-renames: иначе переименованный в секрет файл не попадёт в A
    const log = await folderGit(top, ['log', '--all', '--diff-filter=A', '--no-renames', '--name-only', '--format=', '-z'], signal);
    const n = new Set(log.split('\0').filter(isSessionSecret)).size;
    if (n) throw new Error(`${n} path(s) in this folder's git history look like secrets and Codex can read git objects: use Claude or clean the history`);
  }
  gitSeen.set(top, { common, id: await fileId(common) });
  if (engine === 'codex') return { denyRead: secrets, denyWrite: [common, ...(existsSync(hooks) && !isInsideRoots(hooks, [common], FLAVOR) ? [hooks] : []), ...gitFile] };
  return { denyRead: secrets, denyWrite: [...GIT_DENY_WRITE.map((n) => path.join(common, n)), hooks, ...gitFile] };
}

/** Куда можно пушить папку: `https://`, `ssh://` или `user@host:path`. Файлы, локальные пути и транспорт `ext::` — нет. */
export const isPushableRemote = (url: string) => /^(?:https|ssh):\/\/\S+$/.test(url) || /^\w[\w.-]*@[\w.-]+:\S+$/.test(url);

/** Карточка кнопки «Пуш»: ветка, её вершина, адрес origin и что уйдёт к upstream. Только чтение, без `status`. */
export async function folderStat(m: { requestId: string; repoPath: string }, ctx: Pick<JobContext, 'roots' | 'signal'>): Promise<RunnerMessage> {
  try {
    await assertGitIntact(m.repoPath);
    const top = await resolveRepo(m.repoPath, ctx);
    const g = (...args: string[]) => folderGit(top, args, ctx.signal);
    const branch = await g('branch', '--show-current');
    if (!branch) throw new Error('HEAD is detached: check out a branch to push it');
    const sha = await g('rev-parse', 'HEAD');
    const remote = await g('ls-remote', '--get-url', 'origin');
    const upstream = await g('rev-parse', '--verify', '--quiet', '@{u}').catch(() => '');
    // без upstream уходит вся ветка: diff от пустого дерева
    const range = upstream ? [`${upstream}...${sha}`] : [await g('hash-object', '-t', 'tree', '/dev/null'), sha];
    const commits = Number(await g('rev-list', '--count', upstream ? `${upstream}..${sha}` : sha));
    const stat = await g('diff', '--stat', '--no-ext-diff', '--no-textconv', ...range, '--');
    return { type: 'folder.stat', requestId: m.requestId, ok: true, branch, sha, remote, commits, stat: stat.slice(0, 16_000) };
  } catch (e) {
    return { type: 'folder.stat', requestId: m.requestId, ok: false, error: (e as Error).message.slice(0, 4_000) };
  }
}

/**
 * Пуш по кнопке (R29): коммит и адрес — с карточки, а не текущие. Пушит чистый клон: ни хуки, ни конфиг папки, куда писала модель, не исполняются.
 * `allowFileRemote` — только для тестов: локальный bare-репозиторий вместо сети.
 */
/** gitleaks по новым коммитам; null — чисто (или gitleaks не установлен — тогда предупреждение в лог раннера). */
export async function scanSecrets(top: string, base: string, sha: string, signal: AbortSignal, required = false): Promise<string | null> {
  try {
    await run('gitleaks', ['git', '--no-banner', '--redact', '--exit-code', '1', `--log-opts=${base}..${sha}`, top], { signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return null;
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string; stderr?: string };
    if (err.code === 'ENOENT') {
      if (required) return 'gitleaks is not installed, so nothing is landed without a secret scan';
      console.warn('[runner] gitleaks is not installed: agent commits are imported without a secret scan');
      return null;
    }
    return (err.stdout || err.stderr || 'leak').split('\n').filter((l) => /Finding|RuleID|File/.test(l)).slice(0, 6).join('; ') || 'leak found';
  }
}

// по одному на раннер: две задачи подряд не должны отбивать пуш друг друга
let landing: Promise<unknown> = Promise.resolve();

/**
 * Готовая ветка задачи → `dev` на origin: чистый клон, слияние там, пуш ровно получившегося SHA без force. `main` здесь не упоминается и не трогается.
 * На origin нет `dev` (или нет origin) — skipped, всё как раньше. Конфликт, секрет или отказ пуша — ok:false, на origin ничего не попало.
 */
export function integrateBranch(m: { jobId: string; repoPath: string; branch: string }, ctx: Pick<JobContext, 'roots' | 'scratchDir'> & { allowFileRemote?: boolean }): Promise<RunnerMessage> {
  const run = landing.then(() => land(m, ctx));
  landing = run;
  return run;
}

async function land(m: { jobId: string; repoPath: string; branch: string }, ctx: Pick<JobContext, 'roots' | 'scratchDir'> & { allowFileRemote?: boolean }): Promise<RunnerMessage> {
  const { jobId, branch } = m;
  const signal = AbortSignal.timeout(420_000);
  const env = { GIT_ALLOW_PROTOCOL: ctx.allowFileRemote ? 'https:ssh:file' : 'https:ssh' };
  const skipped: RunnerMessage = { type: 'branch.integrated', jobId, ok: true, branch, skipped: true };
  let clone: string | undefined;
  try {
    const top = await resolveRepo(m.repoPath, { roots: ctx.roots, signal });
    const sha = await git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], signal).catch(() => {
      throw new Error(`branch ${branch} does not exist`);
    });
    const remote = await git(top, ['ls-remote', '--get-url', 'origin'], signal);
    if (remote === 'origin' || (!ctx.allowFileRemote && !isPushableRemote(remote))) return skipped;
    await fs.mkdir(ctx.scratchDir, { recursive: true });
    if (!(await git(ctx.scratchDir, ['ls-remote', '--heads', remote, 'refs/heads/dev'], signal, 60_000, env))) return skipped;
    clone = await fs.mkdtemp(path.join(ctx.scratchDir, 'land-'));
    await git(ctx.scratchDir, ['clone', '-q', '--no-local', '--no-hardlinks', '--no-checkout', top, clone], signal, 300_000);
    await git(clone, ['fetch', '-q', '--no-tags', remote, '+refs/heads/dev:refs/remotes/up/dev'], signal, 120_000, env);
    const leak = await scanSecrets(clone, 'refs/remotes/up/dev', sha, signal, true);
    if (leak) throw new Error(`gitleaks found a secret in the task's commits: ${leak}`);
    await git(clone, ['checkout', '-q', '-B', 'land', 'refs/remotes/up/dev'], signal, 120_000);
    await git(clone, [...AGENT_IDENTITY, '-c', 'commit.gpgsign=false', 'merge', '-q', '--ff', '--no-edit', '-m', `Merge ${branch} into dev`, sha], signal, 120_000).catch((e: Error) => {
      throw new Error(`merge conflict with dev: ${e.message}`);
    });
    const merged = await git(clone, ['rev-parse', 'HEAD'], signal);
    await git(clone, ['push', '--porcelain', remote, `${merged}:refs/heads/dev`], signal, 120_000, env);
    return { type: 'branch.integrated', jobId, ok: true, branch, sha: merged.slice(0, 12) };
  } catch (e) {
    return { type: 'branch.integrated', jobId, ok: false, branch, error: (e as Error).message.replace(/\/\/[^@/\s]+@/g, '//').slice(0, 4_000) };
  } finally {
    if (clone) await fs.rm(clone, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

export async function folderPush(
  m: { requestId: string; repoPath: string; branch: string; sha: string; remote: string },
  ctx: Pick<JobContext, 'roots' | 'scratchDir' | 'signal'> & { allowFileRemote?: boolean },
): Promise<RunnerMessage> {
  let clone: string | undefined;
  try {
    await assertGitIntact(m.repoPath);
    if (!ctx.allowFileRemote && !isPushableRemote(m.remote)) throw new Error(`remote address is not allowed: ${m.remote}`);
    const top = await resolveRepo(m.repoPath, ctx);
    if (busyFolders.has(top)) throw new Error('a session run is active in this folder');
    await fs.mkdir(ctx.scratchDir, { recursive: true });
    clone = await fs.mkdtemp(path.join(ctx.scratchDir, 'push-'));
    await git(ctx.scratchDir, ['clone', '-q', '--no-local', '--no-hardlinks', '--no-checkout', top, clone], ctx.signal, 300_000);
    await git(clone, ['push', '--porcelain', m.remote, `${m.sha}:refs/heads/${m.branch}`], ctx.signal, 120_000, { GIT_ALLOW_PROTOCOL: ctx.allowFileRemote ? 'https:ssh:file' : 'https:ssh' });
    return { type: 'folder.pushed', requestId: m.requestId, ok: true };
  } catch (e) {
    return { type: 'folder.pushed', requestId: m.requestId, ok: false, error: (e as Error).message.slice(0, 4_000) };
  } finally {
    if (clone) await fs.rm(clone, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
