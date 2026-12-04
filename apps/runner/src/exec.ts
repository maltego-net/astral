// kityz-exec: недоверенная часть раннера (шаг 3.5). Работает ВНУТРИ изолированного WSL-дистрибутива под agent:
// свой клон репо в ~/workspaces/<taskId>, движок, коммит / checkpoint / факты — тот же runJob, что и раньше.
// Учёток нет, оригинал репо смонтирован только на чтение, interop выключен. С раннером говорит только stdin/stdout:
//   stdin:  одна строка {start} → потом {http.reply} и {cancel};
//   stdout: кадры RunnerMessage (job.event, job.finished), {t:'workspace'}, {t:'http'} — запросы Team MCP к оркестратору.
// Токена запуска здесь нет: Team MCP ходит в локальный relay, а раннер подставляет токен сам.
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { EngineId, OrchestratorJobStart } from '@kityz/core';
import type { z } from 'zod';
import { EXCLUDED, git, runJob } from './job.ts';

type JobStart = z.infer<typeof OrchestratorJobStart>;

export interface ExecStart {
  t: 'start';
  job: JobStart;
  /** Путь репо внутри дистрибутива (точка монтирования только на чтение), например /src/crew-sandbox. */
  repo: string | null;
  engines: EngineId[];
  timeoutMs?: number | undefined;
  simulateLimitAfter?: number | undefined;
  simulateLimit?: EngineId[] | undefined;
  /** Каталог вложений задачи (/var/lib/kityz/attachments/<taskId>), его наполнил раннер через kityz-recv. */
  attachmentsDir?: string | undefined;
}

const HOME = os.homedir();
const WORKSPACES = path.join(HOME, 'workspaces');

/**
 * Клон задачи `~/workspaces/<taskId>` на ветке `branch`: первый запуск — `git clone --no-local` из /src,
 * следующие переиспользуют (как worktree в 3.4: не та ветка или незаконченный rebase — ошибка, ничего не чиним).
 */
export async function prepareClone(src: string, taskId: string, branch: string, signal: AbortSignal, baseBranch?: string): Promise<{ dir: string; base: string }> {
  if (!src.startsWith('/src/') || src.includes('..')) throw new Error(`repository ${src} is not under /src`);
  const dir = path.join(WORKSPACES, taskId);
  const baseFile = path.join(dir, '.git', 'kityz-base');
  if (existsSync(dir)) {
    const current = await git(dir, ['branch', '--show-current'], signal);
    if (current !== branch) throw new Error(`workspace ${dir} is on branch "${current || '(detached)'}", expected ${branch}`);
    for (const p of ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD'])
      if (existsSync(path.join(dir, '.git', p))) throw new Error(`a git operation is in progress in ${dir} (${p}); finish or abort it by hand`);
    return { dir, base: (await fs.readFile(baseFile, 'utf8').catch(() => '')).trim() || (await git(dir, ['rev-parse', 'HEAD'], signal)) };
  }
  await fs.mkdir(WORKSPACES, { recursive: true });
  // --no-local: свои объекты, без hardlink'ов на файлы владельца; origin — путь только на чтение, push туда невозможен
  await git(WORKSPACES, ['clone', '-q', '--no-local', '--no-hardlinks', src, dir], signal, 300_000);
  const has = (ref: string) =>
    git(dir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${ref}`], signal).then(
      () => true,
      () => false,
    );
  const remote = await has(branch);
  // ветка уже была (продолжение после пересоздания дистрибутива) — продолжаем её; зависимая задача — от ветки зависимости;
  // иначе — новая от текущей ветки репо
  const from = !remote && baseBranch && (await has(baseBranch)) ? `origin/${baseBranch}` : null;
  await git(dir, ['checkout', '-q', '-b', branch, ...(remote ? [`origin/${branch}`] : from ? [from] : [])], signal);
  const base = await git(dir, ['rev-parse', remote ? `origin/HEAD` : 'HEAD'], signal).catch(() => git(dir, ['rev-parse', 'HEAD'], signal));
  await fs.writeFile(baseFile, `${base}\n`);
  await fs.appendFile(path.join(dir, '.git', 'info', 'exclude'), `\n# kityz\n${EXCLUDED.join('\n')}\n`);
  return { dir, base };
}

/** Relay для Team MCP: локальный HTTP → кадр {t:'http'} раннеру → его ответ. Токен запуска знает только раннер. */
function startRelay(out: (m: object) => void): Promise<{ url: string; reply: (id: number, status: number, body: string) => void; close: () => void }> {
  let next = 1;
  const waiting = new Map<number, http.ServerResponse>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const id = next++;
      waiting.set(id, res);
      out({ t: 'http', id, method: req.method, path: (req.url ?? '/').replace(/^\//, ''), body: Buffer.concat(chunks).toString('utf8') });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        reply: (id, status, body) => {
          const res = waiting.get(id);
          waiting.delete(id);
          res?.writeHead(status, { 'content-type': 'application/json' }).end(body);
        },
        close: () => server.close(),
      });
    }),
  );
}

export async function main() {
  const out = (m: object) => process.stdout.write(`${JSON.stringify(m)}\n`);
  const ctl = new AbortController();
  const lines = readline.createInterface({ input: process.stdin });
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  let started = false;
  for await (const line of lines) {
    const m = JSON.parse(line) as ExecStart | { t: 'http.reply'; id: number; status: number; body: string } | { t: 'cancel' };
    if (m.t === 'cancel') ctl.abort();
    else if (m.t === 'http.reply') relay?.reply(m.id, m.status, m.body);
    else if (m.t === 'start' && !started) {
      started = true;
      relay = await startRelay(out);
      const s = m;
      const team = path.join(import.meta.dirname, 'team-mcp.mjs');
      void runJob(s.job, {
        roots: ['/src'],
        engines: s.engines,
        worktreesDir: WORKSPACES,
        scratchDir: path.join(HOME, 'scratch'),
        runsDir: path.join(HOME, 'runs'),
        timeoutMs: s.timeoutMs,
        simulateLimitAfter: s.simulateLimitAfter,
        simulateLimit: s.simulateLimit,
        sandbox: true,
        // в дистрибутиве агент — отдельный пользователь: его навыки и плагины не личные настройки владельца
        extensions: true,
        // путь проверяем и здесь: исполнитель получает его от раннера, но читать разрешено только внутри корня вложений
        ...(s.attachmentsDir && /^\/var\/lib\/kityz\/attachments\/[A-Za-z0-9_-]{1,64}$/.test(s.attachmentsDir) && { attachmentsDir: s.attachmentsDir }),
        // relay вместо оркестратора; KITYZ_JOB_TOKEN — заглушка, настоящий токен подставит раннер
        ...(existsSync(team) && { teamMcp: { command: process.execPath, args: [team], apiBase: relay.url } }),
        workspace: (job, ctx) => prepareClone(s.repo!, job.taskId, job.branch!, ctx.signal, job.baseBranch),
        cloneSource: async () => {
          if (!s.repo?.startsWith('/src/') || s.repo.includes('..')) throw new Error(`repository ${s.repo} is not under /src`);
          return s.repo;
        },
        onWorkspace: (dir, base) => out({ t: 'workspace', dir, base }),
        send: out,
        signal: ctl.signal,
      }).finally(() => {
        relay?.close();
        lines.close();
      });
    }
  }
}
