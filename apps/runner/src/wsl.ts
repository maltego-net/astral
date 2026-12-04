// Исполнитель `wsl` (шаг 3.5): модель работает только внутри изолированного дистрибутива, раннер на Windows — доверенный.
// Раннер: запускает kityz-exec через wsl.exe (аргументы массивом, без shell), проксирует Team MCP с токеном запуска,
// импортирует ветку задачи в репо владельца через git bundle + fetch (config и хуки клона не переносятся),
// перед обновлением ветки — gitleaks по новым коммитам.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { isInsideRoots, parseRunnerMessage, type EngineId, type OrchestratorJobStart, type RunnerMessage } from '@kityz/core';
import type { z } from 'zod';
import { execFileAsync, git, resolveRepo, scanSecrets, type JobContext } from './job.ts';
import type { ExecStart } from './exec.ts';
import type { AttachmentMeta } from '@kityz/core';

type JobStart = z.infer<typeof OrchestratorJobStart>;
type Finished = Extract<RunnerMessage, { type: 'job.finished' }>;

export interface WslConfig {
  distro: string;
  /** Корень репо на Windows → точка монтирования внутри дистрибутива (только на чтение): `C:\work\crew-sandbox` → `/src/crew-sandbox`. */
  mounts: Record<string, string>;
  /** Для тестов: чем запускать вместо wsl.exe (получает те же аргументы). */
  wslBin?: { file: string; args: string[] } | undefined;
}

/** Аргументы wsl.exe: всё массивом, никакой строки для shell — имя дистрибутива и путь не могут стать командой. */
export function wslArgs(distro: string, user: 'agent' | 'root', command: string[]): string[] {
  if (!/^[A-Za-z0-9._-]+$/.test(distro)) throw new Error(`bad WSL distro name: ${distro}`);
  return ['-d', distro, '-u', user, '--cd', '~', '--', ...command];
}

/** Точка монтирования для репо задачи: репо должно лежать внутри одного из смонтированных корней. */
export function mountFor(repoTop: string, mounts: Record<string, string>): string {
  for (const [win, linux] of Object.entries(mounts)) {
    if (!isInsideRoots(repoTop, [win], 'win32')) continue;
    const rel = path.win32.relative(path.win32.resolve(win), path.win32.resolve(repoTop)).split('\\').filter(Boolean);
    return path.posix.join(linux, ...rel);
  }
  throw new Error(`repository ${repoTop} is not mounted into the agent sandbox (add it to WSL_MOUNTS and rerun scripts/wsl/setup.ps1)`);
}

function spawnWsl(cfg: WslConfig, user: 'agent' | 'root', command: string[]) {
  const args = wslArgs(cfg.distro, user, command);
  const bin = cfg.wslBin ?? { file: 'wsl.exe', args: [] };
  return spawn(bin.file, [...bin.args, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

/** Пользователь kityz-in и каталог вложений: /var/lib/kityz (root) → attachments (kityz-in, 0711: agent не листает — taskDirName), у agent прав на запись нет ни на одном уровне. */
const ENSURE_ATTACHMENTS = [
  'id -u kityz-in >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin kityz-in',
  'install -d -o root -g root -m 0755 /var/lib/kityz',
  'install -d -o kityz-in -g kityz-in -m 0711 /var/lib/kityz/attachments',
].join(' && ');

/** Код исполнителя в дистрибутиве: /opt/kityz/{exec,team-mcp,kityz-recv}.mjs, пишет root — agent не может их подменить. */
export async function deployExec(cfg: WslConfig, files: Record<string, string>): Promise<'deployed' | 'up to date'> {
  const version = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16);
  const run = (cmd: string[], input?: string) =>
    new Promise<string>((resolve, reject) => {
      const p = spawnWsl(cfg, 'root', cmd);
      let out = '';
      let err = '';
      p.stdout.on('data', (d: Buffer) => (out += d));
      p.stderr.on('data', (d: Buffer) => (err += d));
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`wsl ${cmd.join(' ')}: ${err.trim() || `exit ${code}`}`))));
      p.stdin.end(input ?? '');
    });
  await run(['sh', '-c', ENSURE_ATTACHMENTS]);
  if ((await run(['cat', '/opt/kityz/VERSION']).catch(() => '')) === version) return 'up to date';
  for (const [name, body] of Object.entries(files)) {
    if (!/^[\w.-]+$/.test(name)) throw new Error(`bad file name ${name}`);
    await run(['tee', `/opt/kityz/${name}`], body);
  }
  await run(['tee', '/opt/kityz/VERSION'], version);
  return 'deployed';
}

/** Ветка задачи из клона агента → репо владельца: bundle (только новые коммиты) → fetch во временный ref → gitleaks → ветка. */
export async function importBranch(
  cfg: WslConfig,
  top: string,
  ws: { dir: string; base: string },
  branch: string,
  signal: AbortSignal,
  attachments: readonly AttachmentMeta[] = [],
): Promise<{ ok: true; sha: string | null; binaries?: { path: string; size: number }[] } | { ok: false; error: string }> {
  const bundle = path.join(os.tmpdir(), `kityz-${randomUUID()}.bundle`);
  const tmpRef = `refs/kityz/incoming/${branch}`;
  try {
    const head = await wslOutput(cfg, ['git', '-C', ws.dir, 'rev-parse', `refs/heads/${branch}`]);
    if (head === ws.base) return { ok: true, sha: null }; // новых коммитов нет
    const make = async (thin: boolean) => {
      await fs.writeFile(bundle, await wslBinary(cfg, ['git', '-C', ws.dir, 'bundle', 'create', '-', `refs/heads/${branch}`, ...(thin ? [`^${ws.base}`] : [])]));
      await git(top, ['fetch', '-q', '--no-tags', bundle, `+refs/heads/${branch}:${tmpRef}`], signal, 120_000);
    };
    // база клона есть в репо владельца (клон из него) — переносим только новое; если нет — целиком
    await make(true).catch(() => make(false));
    const sha = await git(top, ['rev-parse', tmpRef], signal);
    const leak = await scanSecrets(top, ws.base, sha, signal);
    if (leak) return { ok: false, error: `gitleaks found a secret in the agent's commits, the branch was not imported: ${leak}` };
    const blocked = await attachmentGuard(top, sha, attachments, signal);
    if (blocked) return { ok: false, error: `security_block: ${blocked}, the branch was not imported` };
    const binaries = await addedBinaries(top, ws.base, sha, signal);
    const worktrees = await git(top, ['worktree', 'list', '--porcelain'], signal);
    if (worktrees.split('\n').includes(`branch refs/heads/${branch}`)) return { ok: false, error: `${branch} is checked out in your repository; switch away from it to import the agent's work` };
    await git(top, ['update-ref', `refs/heads/${branch}`, sha], signal);
    return { ok: true, sha: sha.slice(0, 7), ...(binaries.length && { binaries }) };
  } catch (e) {
    return { ok: false, error: `import failed: ${(e as Error).message}` };
  } finally {
    await git(top, ['update-ref', '-d', tmpRef], signal).catch(() => {});
    await fs.rm(bundle, { force: true });
  }
}

/**
 * Guard вложений (4.6): новые для репо владельца коммиты (их объекты не достижимы из его веток, тегов и remote —
 * база клона тут не участвует, её агент может переписать) не трогают .kityz/ и не содержат точную копию вложения задачи.
 */
export async function attachmentGuard(top: string, sha: string, attachments: readonly AttachmentMeta[], signal: AbortSignal): Promise<string | null> {
  const fresh = [sha, '--not', '--branches', '--tags', '--remotes'];
  const paths = (await git(top, ['log', '--format=', '--name-only', '--no-renames', ...fresh], signal, 120_000)).split('\n').filter(Boolean);
  const kityz = paths.find((p) => p === '.kityz' || p.startsWith('.kityz/'));
  if (kityz) return `a file under .kityz/ was committed: ${kityz}`;
  const guarded = new Map(attachments.filter((a) => !a.commitAllowed).map((a) => [a.gitBlob, a.name]));
  if (!guarded.size) return null;
  for (const line of (await git(top, ['rev-list', '--objects', ...fresh], signal, 120_000)).split('\n')) {
    const name = guarded.get(line.slice(0, 40));
    if (name) return `attachment committed: ${name}`;
  }
  return null;
}

/** Бинарные файлы, которые ветка добавила или изменила (от базы клона, только для показа в карточке push). */
async function addedBinaries(top: string, base: string, sha: string, signal: AbortSignal): Promise<{ path: string; size: number }[]> {
  const stat = await git(top, ['diff', '--numstat', '--no-renames', '--diff-filter=AM', base, sha], signal).catch(() => '');
  const files = stat.split('\n').filter((l) => l.startsWith('-\t-\t')).map((l) => l.slice(4)).slice(0, 200);
  return Promise.all(files.map(async (p) => ({ path: p, size: Number(await git(top, ['cat-file', '-s', `${sha}:${p}`], signal).catch(() => '0')) })));
}


function wslBinary(cfg: WslConfig, cmd: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawnWsl(cfg, 'agent', cmd);
    const chunks: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (d: Buffer) => chunks.push(d));
    p.stderr.on('data', (d: Buffer) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(err.trim() || `exit ${code}`))));
    p.stdin.end();
  });
}
export const wslOutput = async (cfg: WslConfig, cmd: string[]) => (await wslBinary(cfg, cmd)).toString('utf8').trim();

/**
 * job.start → kityz-exec в дистрибутиве. Кадры событий пересылаются оркестратору как есть (после проверки схемы и jobId),
 * запросы Team MCP — в оркестратор с токеном запуска (только /api/mcp/*), итог — после импорта ветки.
 */
export async function runInWsl(m: JobStart, ctx: JobContext & { wsl: WslConfig; apiBase?: string | undefined; attachments?: () => readonly AttachmentMeta[] }): Promise<void> {
  const fail = (error: string) => ctx.send({ type: 'job.finished', jobId: m.jobId, status: 'failed', error });
  let top: string | null = null;
  let repo: string | null = null;
  try {
    if (!ctx.engines.includes(m.engine)) throw new Error(`engine ${m.engine} is not available on this machine`);
    if (m.workdir !== 'scratch') {
      top = await resolveRepo(m.repoPath!, ctx);
      repo = mountFor(top, ctx.wsl.mounts);
    }
  } catch (e) {
    ctx.send({ type: 'job.event', jobId: m.jobId, seq: 0, at: new Date().toISOString(), event: { type: 'error', message: (e as Error).message } });
    return fail((e as Error).message);
  }

  const start: ExecStart = {
    t: 'start',
    // настоящий токен в дистрибутив не уходит: Team MCP там ходит в relay исполнителя, токен подставляем здесь
    job: { ...m, ...(m.mcpToken && { mcpToken: 'relay'.padEnd(32, '-') }) },
    repo,
    engines: ctx.engines as EngineId[],
    timeoutMs: ctx.timeoutMs,
    simulateLimitAfter: ctx.simulateLimitAfter,
    simulateLimit: ctx.simulateLimit as EngineId[] | undefined,
    attachmentsDir: ctx.attachmentsDir,
  };
  const p = spawnWsl(ctx.wsl, 'agent', ['node', '/opt/kityz/exec.mjs']);
  const write = (x: object) => p.stdin.writable && p.stdin.write(`${JSON.stringify(x)}\n`);
  write(start);
  const onAbort = () => {
    write({ t: 'cancel' });
    setTimeout(() => p.kill(), 15_000).unref(); // исполнитель сам делает checkpoint; не успел — рвём
  };
  ctx.signal.addEventListener('abort', onAbort, { once: true });

  let stderr = '';
  p.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4_000)));
  let ws: { dir: string; base: string } | null = null;
  let finished: Finished | null = null;
  const lines = readline.createInterface({ input: p.stdout });
  lines.on('line', (line) => {
    let x: { t?: string; type?: string; id?: number; method?: string; path?: string; body?: string; dir?: string; base?: string };
    try {
      x = JSON.parse(line);
    } catch {
      return; // мусор из недоверенной зоны — молча мимо
    }
    if (x.t === 'workspace' && typeof x.dir === 'string' && typeof x.base === 'string' && /^\/home\/agent\/workspaces\/[\w-]+$/.test(x.dir) && /^[0-9a-f]{40}$/.test(x.base)) ws = { dir: x.dir, base: x.base };
    else if (x.t === 'http' && typeof x.id === 'number') void relay(x.id, x.method ?? 'GET', x.path ?? '', x.body ?? '');
    else if (x.type) {
      const r = parseRunnerMessage(line);
      if (!r.ok || !('jobId' in r.value) || r.value.jobId !== m.jobId) return;
      if (r.value.type === 'job.finished') finished = r.value;
      else if (r.value.type === 'job.event') ctx.send(r.value);
    }
  });
  const relay = async (id: number, method: string, p2: string, body: string) => {
    // исполнитель недоверенный: только инструменты команды этого запуска
    if (!ctx.apiBase || !m.mcpToken || !/^api\/mcp\/[\w/.-]+$/.test(p2) || !['GET', 'POST'].includes(method)) return write({ t: 'http.reply', id, status: 403, body: '{"error":"forbidden"}' });
    try {
      const res = await fetch(new URL(p2, ctx.apiBase), { method, headers: { authorization: `Bearer ${m.mcpToken}`, ...(body && { 'content-type': 'application/json' }) }, ...(body && method === 'POST' && { body }) });
      write({ t: 'http.reply', id, status: res.status, body: await res.text() });
    } catch (e) {
      write({ t: 'http.reply', id, status: 502, body: JSON.stringify({ error: `orchestrator is unreachable: ${(e as Error).message}` }) });
    }
  };

  const code = await new Promise<number | null>((resolve) => {
    p.on('error', (e) => {
      stderr += e.message;
      resolve(null);
    });
    p.on('close', resolve);
  });
  ctx.signal.removeEventListener('abort', onAbort);
  if (!finished) {
    if (ctx.signal.aborted) return void ctx.send({ type: 'job.finished', jobId: m.jobId, status: 'cancelled' });
    return fail(`the agent executor in WSL exited (${code ?? 'spawn error'}) without a result: ${stderr.trim().slice(-1_000) || 'no output'}`);
  }
  let f: Finished = finished;
  // работа агента → ветка в репо владельца: после каждого запуска с коммитом (и итогового, и checkpoint)
  const committed = f.status === 'done' && /Committed [0-9a-f]+/.test(f.summary ?? '');
  // readonly / ephemeral не импортируются никогда — решает раннер, а не недоверенный исполнитель
  if (m.workdir === 'worktree' && top && ws && m.branch && (committed || f.checkpoint?.ok)) {
    // guard видит и вложения, доставленные посреди запуска
    const r = await importBranch(ctx.wsl, top, ws, m.branch, AbortSignal.timeout(180_000), ctx.attachments?.() ?? m.attachments ?? []);
    if (r.ok && r.binaries) f = { ...f, binaries: r.binaries } as Finished;
    if (!r.ok) {
      if (committed) f = { ...f, status: 'failed', summary: undefined, error: `the agent finished, but its work was not imported: ${r.error}` } as Finished;
      else f = { ...f, checkpoint: { ok: false, error: r.error }, ...(f.facts && { facts: `${f.facts}\n\n### Import\nFAILED: ${r.error}` }) } as Finished;
    }
  }
  ctx.send(JSON.parse(JSON.stringify(f)) as Finished);
}
