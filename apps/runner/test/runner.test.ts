// Раннер против настоящего оркестратора на случайном порту и настоящего git во временной папке.
// Движок — поддельный CLI из @kityz/engines, проигрывающий записанный вывод claude/codex.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppOptions } from '@kityz/orchestrator/app';
import { openDb, type Db } from '@kityz/orchestrator/db';
import { ENGINES } from '@kityz/engines';
import { backoffDelay, startRunner, type Runner, type RunnerConfig } from '../src/runner.ts';

/** Запуск, уже отданный раннеру (минуя очередь). */
function startedJob(db: Db, taskId: string, engine: 'claude' | 'codex', machineId: string): string {
  const id = db.jobs.create({ taskId });
  db.jobs.start(id, engine, machineId);
  return id;
}


const APP_TOKEN = 'a'.repeat(32);
const TOKENS = { 'home-pc': 'h'.repeat(32), 'work-pc': 'w'.repeat(32) };
const auth = { authorization: `Bearer ${APP_TOKEN}` };
const ENGINES_TEST = new URL('../../../packages/engines/test/', import.meta.url);
const FAKE_CLI = fileURLToPath(new URL('fake-cli.mjs', ENGINES_TEST));
const FIXTURE = (name: string) => fileURLToPath(new URL(`fixtures/${name}.jsonl`, ENGINES_TEST));

let db: Db;
let app: FastifyInstance | undefined;
let port: number;
let tmp: string;
let root: string;
const runners: Runner[] = [];

/** Поднимает оркестратор; повторный вызов — «перезапуск» на том же порту с той же БД. */
async function startOrchestrator(opts: Partial<AppOptions> = {}) {
  app = await buildApp({ db, appToken: APP_TOKEN, runnerTokens: TOKENS, ...opts });
  await app.listen({ host: '127.0.0.1', port });
  port = (app.server.address() as AddressInfo).port;
}

/** Раннер с поддельными движками; `delay` — пауза между строками вывода движка. */
function runner(over: Partial<RunnerConfig> & { delay?: number } = {}) {
  const { delay = 0, ...rest } = over;
  const bin = (fixture: string) => ({ file: process.execPath, args: [FAKE_CLI, FIXTURE(fixture), String(delay), '0'] });
  const r = startRunner({
    url: `ws://127.0.0.1:${port}/runner`,
    token: TOKENS['home-pc'],
    machineId: 'home-pc',
    name: 'Test PC',
    roots: [root],
    engines: ['claude', 'codex'],
    worktreesDir: path.join(tmp, 'worktrees'),
    runsDir: path.join(tmp, 'runs'),
    scratchDir: path.join(tmp, 'scratch'),
    engineBin: { claude: bin('claude-success'), codex: bin('codex-success') },
    backoffBaseMs: 20,
    backoffMaxMs: 100,
    log: () => {},
    ...rest,
  });
  runners.push(r);
  return r;
}

const once = (r: Runner, event: 'online' | 'offline') => new Promise<void>((res) => r.once(event, () => res()));
const machines = async () => (await app!.inject({ url: '/machines', headers: auth })).json();

function gitRepo(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
  g('init', '-q');
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  return dir;
}

/** Создаёт задачу на home-pc и запускает её; возвращает id запуска. */
async function run(repoPath: string, engine?: string) {
  const task = (await app!.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'Test', assignee: 'dev', target: { machineId: 'home-pc', repoPath } } })).json();
  const r = await app!.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth, ...(engine ? { payload: { engine } } : {}) });
  expect(r.statusCode).toBe(202);
  return r.json().id as string;
}
/** Ветка и worktree задачи запуска: с 3.4 они принадлежат задаче. */
const br = (jobId: string) => db.tasks.get(db.jobs.get(jobId)!.taskId)!.branch!;
const wt = (jobId: string) => path.join(tmp, 'worktrees', db.jobs.get(jobId)!.taskId);
const job = async (id: string) => (await app!.inject({ url: `/jobs/${id}`, headers: auth })).json();
async function finished(id: string) {
  await expect.poll(async () => (await job(id)).status, { timeout: 5_000 }).toMatch(/^(done|failed|cancelled)$/);
  return job(id);
}

beforeEach(() => {
  db = openDb(':memory:');
  port = 0;
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-runner-')));
  root = path.join(tmp, 'root');
  fs.mkdirSync(root);
});
afterEach(async () => {
  await Promise.all(runners.splice(0).map((r) => r.stop()));
  await app?.close();
  app = undefined;
  delete process.env.FAKE_CLI_DUMP;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

describe('backoffDelay', () => {
  it('удваивается, упирается в максимум, разброс ±25%', () => {
    const mid = () => 0.5;
    expect([0, 1, 2, 3, 10].map((a) => backoffDelay(a, 1_000, 60_000, mid))).toEqual([1_000, 2_000, 4_000, 8_000, 60_000]);
    expect(backoffDelay(0, 1_000, 60_000, () => 0)).toBe(750);
    expect(backoffDelay(0, 1_000, 60_000, () => 0.9999)).toBe(1_250);
  });
});

describe('соединение', () => {
  it('hello с roots из конфига → машина online; stop → offline', async () => {
    await startOrchestrator();
    const r = runner();
    await once(r, 'online');
    expect(await machines()).toMatchObject([{ id: 'home-pc', name: 'Test PC', online: true, roots: [root] }]);
    expect(await r.stop()).toEqual({ reason: 'stopped' });
    await expect.poll(async () => (await machines())[0].online).toBe(false);
  });

  it('неверный токен (401) → фатально, без переподключения', async () => {
    await startOrchestrator();
    const r = runner({ token: 'x'.repeat(32) });
    expect(await r.done).toMatchObject({ reason: 'fatal', message: expect.stringMatching(/401/) });
  });

  it('MACHINE_ID не совпадает с токеном (4003) → фатально', async () => {
    await startOrchestrator();
    const r = runner({ machineId: 'work-pc' });
    expect(await r.done).toMatchObject({ reason: 'fatal', message: expect.stringMatching(/MACHINE_ID/) });
  });

  it('второй раннер той же машины (4004) → первый останавливается, второй работает', async () => {
    await startOrchestrator();
    const first = runner();
    await once(first, 'online');
    const second = runner();
    await once(second, 'online');
    expect(await first.done).toMatchObject({ reason: 'fatal', message: expect.stringMatching(/another runner/) });
    expect((await machines())[0].online).toBe(true);
  });

  it('оркестратор перезапустился → раннер переподключается сам', async () => {
    await startOrchestrator();
    const r = runner();
    await once(r, 'online');
    const back = once(r, 'online');
    await app!.close();
    await startOrchestrator();
    await back;
    expect((await machines())[0].online).toBe(true);
  });

  it('оркестратор молчит дольше idleTimeout → раннер рвёт связь и подключается заново', async () => {
    await startOrchestrator({ pingIntervalMs: 60_000 });
    const r = runner({ idleTimeoutMs: 100 });
    let onlineCount = 0;
    r.on('online', () => onlineCount++);
    await expect.poll(() => onlineCount, { timeout: 3_000 }).toBeGreaterThanOrEqual(2);
  });
});

describe('задачи', () => {
  it('job.start → worktree задачи на её ветке, движок в нём, события и итог в оркестраторе', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    const dump = path.join(tmp, 'dump.json');
    process.env.FAKE_CLI_DUMP = dump;
    await startOrchestrator();
    await once(runner(), 'online');

    const id = await run(repo);
    const j = await finished(id);
    expect(j).toMatchObject({ status: 'done', engine: 'claude', machineId: 'home-pc', summary: expect.stringMatching(/MEOW/) });
    expect(j.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const wtPath = wt(id);
    const p = ENGINES.claude.parser(wtPath);
    const expected = fs.readFileSync(FIXTURE('claude-success'), 'utf8').split('\n').filter(Boolean).flatMap((l) => p.line(JSON.parse(l)));
    expect(j.events.map((e: { event: unknown }) => e.event)).toEqual(expected); // вся лента движка дошла до оркестратора
    expect(j.events.map((e: { seq: number }) => e.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]); // 6.5: + usage перед done

    const w = wt(id);
    const got = JSON.parse(fs.readFileSync(dump, 'utf8'));
    expect(fs.realpathSync(got.cwd)).toBe(fs.realpathSync(w)); // движок работает в worktree, не в исходном репо
    expect(got.stdin).toBe('Test'); // промпт — заголовок задачи
    expect(got.args).toEqual(expect.arrayContaining(['--max-turns', '80']));
    expect(fs.existsSync(path.join(tmp, 'runs', id, 'claude.stdout.jsonl'))).toBe(true); // сырой лог
    expect(fs.readFileSync(path.join(w, 'README.md'), 'utf8')).toMatch(/^# test\r?\n$/); // \r — если в git включён autocrlf
    expect(execFileSync('git', ['branch', '--show-current'], { cwd: w }).toString().trim()).toBe(br(id));
  });

  it('репозиторий вне белого списка → failed, worktree не создан', async () => {
    const repo = gitRepo(path.join(tmp, 'outside', 'repo'));
    await startOrchestrator();
    await once(runner(), 'online');
    const id = await run(repo);
    const j = await finished(id);
    expect(j).toMatchObject({ status: 'failed', error: expect.stringMatching(/^repoPath is outside allowed roots/) });
    expect(j.events.map((e: { event: { type: string } }) => e.event.type)).toEqual(['error']);
    expect(fs.existsSync(wt(id))).toBe(false);
    // путь вне корней отсекается до обращения к диску: ответ не выдаёт, существует ли папка
    const missing = await finished(await run(path.join(tmp, 'outside', 'nope')));
    expect(missing.error).toMatch(/^repoPath is outside allowed roots/);
  });

  it('junction/symlink внутри корня, ведущий наружу → failed после realpath', async () => {
    const outside = gitRepo(path.join(tmp, 'outside', 'repo'));
    const link = path.join(root, 'link');
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    await startOrchestrator();
    await once(runner(), 'online');
    const j = await finished(await run(link));
    expect(j).toMatchObject({ status: 'failed', error: expect.stringMatching(/resolves outside allowed roots/) });
  });

  it('папка внутри корня, но git-репозиторий начинается выше корня → failed', async () => {
    const big = gitRepo(path.join(tmp, 'big'));
    const sub = path.join(big, 'sub');
    fs.mkdirSync(sub);
    await startOrchestrator();
    await once(runner({ roots: [sub] }), 'online');
    const j = await finished(await run(sub));
    expect(j).toMatchObject({ status: 'failed', error: expect.stringMatching(/git repository root is outside/) });
  });

  it('папка без git или несуществующая → failed', async () => {
    fs.mkdirSync(path.join(root, 'plain'));
    await startOrchestrator();
    await once(runner(), 'online');
    expect((await finished(await run(path.join(root, 'plain')))).status).toBe('failed');
    expect(await finished(await run(path.join(root, 'nope')))).toMatchObject({ status: 'failed', error: expect.stringMatching(/does not exist/) });
  });

  it('работа агента коммитится в ветку задачи; без изменений коммита нет', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    await startOrchestrator();
    await once(runner(), 'online');

    const idle = await run(repo); // поддельный движок ничего не меняет
    expect((await finished(idle)).summary).not.toMatch(/Committed/);
    expect(execFileSync('git', ['rev-list', '--count', br(idle)], { cwd: repo }).toString().trim()).toBe('1');

    process.env.FAKE_CLI_WRITE = 'agent.txt';
    try {
      const id = await run(repo);
      const j = await finished(id);
      expect(j).toMatchObject({ status: 'done', summary: expect.stringMatching(new RegExp(`Committed [0-9a-f]+ to ${br(id)}`)) });
      const log = execFileSync('git', ['log', '-1', '--format=%an <%ae>%n%s%n%b', br(id)], { cwd: repo }).toString();
      expect(log).toMatch(/^Kityz Agent <agent@kityz\.invalid>\nTest\n/);
      expect(log).toContain(`Kityz-Job: ${id}`);
      expect(execFileSync('git', ['show', '--name-only', '--format=', br(id)], { cwd: repo }).toString().trim()).toBe('agent.txt');
      // экран задачи: diff-статистику ветки считает раннер
      expect((await app!.inject({ url: `/tasks/${j.taskId}/diffstat`, headers: auth })).json()).toEqual({ branch: br(id), stat: expect.stringMatching(/agent\.txt \| +1 \+\n 1 file changed, 1 insertion/) });
    } finally {
      delete process.env.FAKE_CLI_WRITE;
    }
  });

  it('пуш по кнопке: ровно ветка задачи в origin, без force; без коммита — 409', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    const origin = path.join(tmp, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', origin]);
    execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: repo });
    await startOrchestrator();
    const r = runner();
    await once(r, 'online');
    const remoteSha = (b: string) => execFileSync('git', ['rev-parse', `refs/heads/${b}`], { cwd: origin }).toString().trim();

    const idle = await run(repo);
    await finished(idle);
    expect((await app!.inject({ method: 'POST', url: `/jobs/${idle}/push`, headers: auth })).json()).toEqual({ error: 'the run has no committed changes, nothing to push' });

    process.env.FAKE_CLI_WRITE = 'agent.txt';
    let id: string;
    try {
      id = await run(repo);
      await finished(id);
    } finally {
      delete process.env.FAKE_CLI_WRITE;
    }
    const push = () => app!.inject({ method: 'POST', url: `/jobs/${id}/push`, headers: auth });
    expect((await push()).statusCode).toBe(202);
    const local = execFileSync('git', ['rev-parse', br(id)], { cwd: repo }).toString().trim();
    await expect.poll(() => db.messages.list('dev', 10).at(-1)?.text, { timeout: 10_000 }).toBe(`Pushed ${br(id)} to origin.`);
    expect(remoteSha(br(id))).toBe(local);
    expect(execFileSync('git', ['for-each-ref', '--format=%(refname)'], { cwd: origin }).toString().trim()).toBe(`refs/heads/${br(id)}`); // больше ничего

    // ветка на remote разошлась — пуш без force её не перезапишет
    const other = path.join(tmp, 'other');
    execFileSync('git', ['clone', '-q', '-b', br(id), origin, other]);
    fs.writeFileSync(path.join(other, 'x.txt'), 'x');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'x', '--allow-empty'], { cwd: other });
    execFileSync('git', ['push', '-q', 'origin', br(id)], { cwd: other });
    const diverged = remoteSha(br(id));
    expect((await push()).statusCode).toBe(202);
    await expect.poll(() => db.messages.list('dev', 10).at(-1)?.text, { timeout: 10_000 }).toMatch(new RegExp(`^Push ${br(id)} failed: git push failed`));
    expect(remoteSha(br(id))).toBe(diverged);
  });

  it('pre-commit хук репо отклонил коммит → failed, изменения остались в worktree', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "secret found" >&2\nexit 1\n', { mode: 0o755 });
    await startOrchestrator();
    await once(runner(), 'online');
    process.env.FAKE_CLI_WRITE = 'agent.txt';
    try {
      const id = await run(repo);
      const j = await finished(id);
      expect(j).toMatchObject({ status: 'failed', error: expect.stringMatching(/commit was rejected[\s\S]*secret found/) });
      expect(fs.existsSync(path.join(wt(id), 'agent.txt'))).toBe(true);
    } finally {
      delete process.env.FAKE_CLI_WRITE;
    }
  });

  it.skipIf(process.platform === 'win32')('агент правит хук владельца в worktree (core.hooksPath=.githooks) → коммит раннера идёт с хуком из основного checkout', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    const mark = path.join(tmp, 'owner-hook').replaceAll('\\', '/');
    fs.mkdirSync(path.join(repo, '.githooks'));
    fs.writeFileSync(path.join(repo, '.githooks', 'pre-commit'), `#!/bin/sh\necho owner >> "${mark}"\n`, { mode: 0o755 });
    const gr = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, stdio: 'pipe' });
    gr('add', '.githooks');
    gr('commit', '-qm', 'hooks');
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: repo });
    await startOrchestrator();
    await once(runner(), 'online');
    // «агент» дописывает в отслеживаемый хук строку, которую shell не исполнит: раннер с этим хуком отклонил бы коммит
    process.env.FAKE_CLI_WRITE = '.githooks/pre-commit';
    try {
      const id = await run(repo);
      expect(await finished(id)).toMatchObject({ status: 'done' });
      expect(fs.readFileSync(mark, 'utf8')).toBe('owner\n'); // хук владельца отработал (gitleaks на месте)
      expect(fs.readFileSync(path.join(wt(id), '.githooks', 'pre-commit'), 'utf8')).toContain('work of the agent'); // правка агента — в ветке, но не исполнялась
    } finally {
      delete process.env.FAKE_CLI_WRITE;
    }
  });

  it('git worktree add не запускает хуки целевого репо', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    const marker = path.join(tmp, 'hook-ran');
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\necho ran > "${marker.replaceAll('\\', '/')}"\n`, { mode: 0o755 });
    // контроль: обычный checkout хук запускает — значит, тест не пустой
    execFileSync('git', ['checkout', '-q', '-b', 'probe'], { cwd: repo });
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker);

    await startOrchestrator();
    await once(runner(), 'online');
    expect((await finished(await run(repo))).status).toBe('done');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('задача на codex → запускается codex, его события доходят', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    await startOrchestrator();
    await once(runner(), 'online');
    const j = await finished(await run(repo, 'codex'));
    expect(j).toMatchObject({ status: 'done', engine: 'codex' });
    expect(j.events.map((e: { event: { type: string } }) => e.event.type)).toContain('running');
  });

  it('readonly (аудит Sec) и ephemeral (ревью): временный клон репо, ничего не коммитится и не остаётся', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    const dump = path.join(tmp, 'dump.json');
    process.env.FAKE_CLI_DUMP = dump;
    process.env.FAKE_CLI_WRITE = 'agent.txt'; // поддельный движок «пишет» всегда — проверяем, что результат выбрасывается
    try {
      await startOrchestrator();
      await once(runner(), 'online');
      for (const [assignee, kind, access] of [['sec', 'task', 'read-only'], ['dev', 'review', 'workspace-write']] as const) {
        const task = (await app!.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'Audit', assignee, kind, target: { machineId: 'home-pc', repoPath: repo } } })).json();
        const id = (await app!.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth, payload: { engine: 'codex' } })).json().id;
        const j = await finished(id);
        expect(j.status).toBe('done');
        expect(j.summary).not.toMatch(/Committed/);
        const got = JSON.parse(fs.readFileSync(dump, 'utf8'));
        expect(path.relative(path.join(tmp, 'scratch'), got.cwd)).toBe(id); // клон во временной папке запуска
        expect(got.args.join(' ')).toContain(access);
        await expect.poll(() => fs.existsSync(path.join(tmp, 'scratch', id))).toBe(false); // удалён сразу после итога
        expect(db.tasks.get(task.id)!.branch).toBeNull();
      }
      expect(execFileSync('git', ['branch', '--format=%(refname:short)'], { cwd: repo }).toString().trim().split('\n')).toHaveLength(1);
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo }).toString()).toBe('');
      expect(fs.existsSync(path.join(tmp, 'worktrees'))).toBe(false);
    } finally {
      delete process.env.FAKE_CLI_WRITE;
    }
  });

  it('чат Life → scratch: временная папка, движок только для чтения, папка удалена, ответ в треде', async () => {
    const dump = path.join(tmp, 'dump.json');
    process.env.FAKE_CLI_DUMP = dump;
    await startOrchestrator();
    await once(runner(), 'online');
    const res = await app!.inject({ method: 'POST', url: '/agents/life/messages', headers: auth, payload: { text: 'Привет' } });
    expect(res.statusCode).toBe(202);
    const j = await finished(res.json().jobId);
    expect(j.status).toBe('done');

    const got = JSON.parse(fs.readFileSync(dump, 'utf8'));
    expect(path.relative(path.join(tmp, 'scratch'), got.cwd)).toBe(res.json().jobId);
    expect(got.args.join(' ')).toContain('read-only'); // Life — на Codex
    expect(got.args.join(' ')).not.toContain('workspace-write');
    await expect.poll(() => fs.existsSync(path.join(tmp, 'scratch', res.json().jobId))).toBe(false); // папку удаляют уже после job.finished
    const msgs = (await app!.inject({ url: '/agents/life/messages', headers: auth })).json();
    expect(msgs.map((m: { author: string }) => m.author)).toEqual(['me', 'life']);
  });

  it('движка нет на машине: оркестратор не отправляет (запуск ждёт), а раннер сам отклоняет чужой job.start', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    await startOrchestrator();
    await once(runner({ engines: ['codex'] }), 'online');
    const task = (await app!.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'T', assignee: 'dev', target: { machineId: 'home-pc', repoPath: repo } } })).json();
    const r = await app!.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth, payload: { engine: 'claude' } });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ status: 'queued', wait: { code: 'machine_offline', text: 'no machine with Claude' } });

    const jobId = startedJob(db, task.id, 'claude', 'home-pc');
    app!.runners.send('home-pc', { type: 'job.start', jobId, taskId: task.id, engine: 'claude', workdir: 'worktree', access: 'write', repoPath: repo, branch: 'kityz/t-x', prompt: 'x', systemPrompt: '', maxTurns: 1 });
    expect(await finished(jobId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/engine claude is not available/) });
  });

  it('job.cancel посреди работы → cancelled', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    await startOrchestrator();
    await once(runner({ delay: 300 }), 'online');
    const id = await run(repo);
    await expect.poll(async () => (await job(id)).events.length).toBeGreaterThanOrEqual(1);
    app!.runners.send('home-pc', { type: 'job.cancel', jobId: id });
    expect((await finished(id)).status).toBe('cancelled');
  });

  it('обрыв связи посреди задачи: события копятся и доходят после переподключения без дублей', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    await startOrchestrator();
    const r = runner({ delay: 150 });
    await once(r, 'online');
    const id = await run(repo);
    await expect.poll(async () => (await job(id)).events.length).toBeGreaterThanOrEqual(1);

    const back = once(r, 'online');
    await app!.close();
    await startOrchestrator();
    await back;

    const j = await finished(id);
    expect(j.status).toBe('done');
    expect(j.events.map((e: { seq: number }) => e.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]); // 6.5: + usage перед done
  });

  it('очередь офлайн переполнена → выброшены старые события, но job.finished дошёл', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    await startOrchestrator();
    const r = runner({ delay: 100, outboxMax: 2 });
    await once(r, 'online');
    const id = await run(repo);
    await expect.poll(async () => (await job(id)).events.length).toBeGreaterThanOrEqual(1);

    await app!.close(); // пока оркестратора нет, движок досылает события и итог в очередь
    await new Promise((res) => setTimeout(res, 2_000)); // задача успевает закончиться без связи
    const back = once(r, 'online');
    await startOrchestrator();
    await back;

    const j = await finished(id);
    expect(j.status).toBe('done');
    const seqs = j.events.map((e: { seq: number }) => e.seq);
    expect(seqs.length).toBeLessThan(7); // часть событий выброшена
    expect(seqs.at(-1)).toBe(6); // самые свежие сохранились
  });
});

describe('handoff и переключение движка (3.4)', () => {
  const newTask = async (repoPath: string) =>
    (await app!.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'Add median', assignee: 'dev', target: { machineId: 'home-pc', repoPath } } })).json() as { id: string };
  const runTask = async (taskId: string) => {
    const r = await app!.inject({ method: 'POST', url: `/tasks/${taskId}/run`, headers: auth });
    expect(r.statusCode, r.body).toBe(202);
    return r.json().id as string;
  };
  const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd }).toString().trim();
  const withWrite = async <T>(f: () => Promise<T>) => {
    process.env.FAKE_CLI_WRITE = 'agent.txt';
    try {
      return await f();
    } finally {
      delete process.env.FAKE_CLI_WRITE;
    }
  };

  it('все запуски задачи — в одном worktree на её ветке; служебные файлы вне git', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    await startOrchestrator();
    await once(runner(), 'online');
    const task = await newTask(repo);
    const [j1, j2] = await withWrite(async () => {
      const a = await runTask(task.id);
      await finished(a);
      const b = await runTask(task.id);
      await finished(b);
      return [a, b];
    });
    expect(wt(j1)).toBe(wt(j2));
    expect(wt(j1)).toBe(path.join(tmp, 'worktrees', task.id));
    expect(br(j1)).toMatch(/^kityz\/[A-Za-z0-9]{8}-add-median$/);
    expect(g(wt(j1), 'branch', '--show-current')).toBe(br(j1));
    expect(g(repo, 'rev-list', '--count', `master..${br(j1)}`, '--')).toBe('2'); // оба запуска закоммитили в одну ветку

    fs.mkdirSync(path.join(wt(j1), '.claude'), { recursive: true });
    fs.writeFileSync(path.join(wt(j1), '.claude', 'settings.local.json'), '{}');
    fs.writeFileSync(path.join(wt(j1), '.kityz', 'HANDOFF.md'), 'x');
    expect(g(wt(j1), 'status', '--porcelain')).toBe('');
    g(wt(j1), 'add', '-A');
    expect(g(wt(j1), 'diff', '--cached', '--name-only')).toBe('');
  });

  it('переиспользование worktree: не та ветка или незаконченный rebase → отказ, ничего не чиним', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    await startOrchestrator();
    await once(runner(), 'online');
    const task = await newTask(repo);
    const j1 = await runTask(task.id);
    await finished(j1);
    g(wt(j1), 'checkout', '-q', '-b', 'other');
    expect(await finished(await runTask(task.id))).toMatchObject({ status: 'failed', error: expect.stringMatching(/is on branch "other", expected kityz\//) });
    g(wt(j1), 'checkout', '-q', br(j1));
    fs.mkdirSync(path.resolve(wt(j1), g(wt(j1), 'rev-parse', '--git-path', 'rebase-merge')), { recursive: true });
    expect(await finished(await runTask(task.id))).toMatchObject({ status: 'failed', error: expect.stringMatching(/a git operation is in progress .*rebase-merge/) });
  });

  it('остановка посреди работы: факты и checkpoint-коммит с трейлерами; без изменений — без коммита', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    await startOrchestrator();
    await once(runner({ delay: 300 }), 'online');
    const cancelled = async (taskId: string) => {
      const id = await runTask(taskId);
      await expect.poll(async () => (await job(id)).events.length).toBeGreaterThanOrEqual(1);
      app!.runners.send('home-pc', { type: 'job.cancel', jobId: id });
      return finished(id);
    };
    const task = await newTask(repo);
    const j = await withWrite(() => cancelled(task.id));
    expect(j).toMatchObject({ status: 'cancelled', checkpoint: { ok: true, sha: expect.stringMatching(/^[0-9a-f]+$/) } });
    expect(g(repo, 'log', '-1', '--format=%s%n%b', br(j.id))).toBe(`wip(kityz): checkpoint before cancelled\nKityz-Checkpoint: true\nKityz-Job: ${j.id}\nKityz-Engine: claude`);
    const facts = db.jobs.facts(j.id)!;
    expect(facts).toMatch(/- stopped: cancelled at .* on claude/);
    expect(facts).toMatch(/### Uncommitted diff\n```diff\n[\s\S]*\+work of the agent/);
    expect(facts).toMatch(/### Checkpoint\ncommitted [0-9a-f]+/);

    const clean = await cancelled((await newTask(repo)).id);
    expect(clean.checkpoint).toBeNull();
    expect(db.jobs.facts(clean.id)).toMatch(/### Checkpoint\nnothing to commit/);
  });

  it('хук не пустил checkpoint → изменения на месте, задача blocked с причиной, продолжения нет', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "gitleaks: secret found" >&2\nexit 1\n', { mode: 0o755 });
    await startOrchestrator();
    await once(runner({ delay: 300 }), 'online');
    const task = await newTask(repo);
    const id = await withWrite(async () => {
      const id = await runTask(task.id);
      await expect.poll(async () => (await job(id)).events.length).toBeGreaterThanOrEqual(1);
      app!.runners.send('home-pc', { type: 'job.cancel', jobId: id });
      await finished(id);
      return id;
    });
    expect((await job(id)).checkpoint).toMatchObject({ ok: false, error: expect.stringMatching(/secret found/) });
    expect(db.tasks.get(task.id)).toMatchObject({ status: 'blocked', blockedReason: expect.stringMatching(/^checkpoint commit failed: .*secret found/), continueFromJob: null });
    expect(g(wt(id), 'status', '--porcelain')).toMatch(/agent\.txt/);
    expect(db.jobs.facts(id)).toMatch(/### Checkpoint\nFAILED, changes are still uncommitted/);
  });

  it('KITYZ_SIMULATE_LIMIT=claude: запуск на claude сразу limit без CLI, задача уходит на codex, claude exhausted', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    await startOrchestrator();
    await once(runner({ simulateLimit: ['claude'] }), 'online');
    const task = await newTask(repo);
    await runTask(task.id);
    await expect.poll(() => db.jobs.byTask(task.id).map((j) => `${j.engine}:${j.status}`), { timeout: 10_000 }).toEqual(['claude:limit', 'codex:done']);
    expect(db.jobs.byTask(task.id)[0]).toMatchObject({ error: expect.stringMatching(/simulated usage limit on claude/), resetAt: expect.any(String) });
    expect(fs.existsSync(path.join(tmp, 'runs', db.jobs.byTask(task.id)[0]!.id))).toBe(false); // CLI не запускался
    expect(db.engines.list()).toMatchObject([{ engine: 'claude', state: 'exhausted' }]);
  });

  it('лимит посреди хода (эмуляция): checkpoint → engine_switched → codex продолжает в том же worktree с handoff → review', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    const dump = path.join(tmp, 'dump.json');
    process.env.FAKE_CLI_DUMP = dump;
    await startOrchestrator();
    await once(runner({ simulateLimitAfter: 1 }), 'online');
    const task = await newTask(repo);
    const first = await withWrite(async () => {
      const id = await runTask(task.id);
      await expect.poll(() => db.jobs.byTask(task.id).map((j) => j.status), { timeout: 10_000 }).toEqual(['limit', 'done']);
      return id;
    });
    const [lim, cont] = db.jobs.byTask(task.id);
    expect(lim).toMatchObject({ id: first, engine: 'claude', kind: 'run', checkpoint: { ok: true } });
    expect(cont).toMatchObject({ engine: 'codex', kind: 'continuation', prevJobId: first, summary: expect.stringMatching(/Committed [0-9a-f]+ to kityz\//) });
    expect(wt(cont!.id)).toBe(wt(first));

    const ev = (await job(cont!.id)).events.map((e: { event: unknown }) => e.event);
    expect(ev[0]).toEqual({ type: 'engine_switched', from: 'claude', to: 'codex', reason: 'usage limit' });
    const got = JSON.parse(fs.readFileSync(dump, 'utf8'));
    expect(got.stdin).toMatch(/started by another agent run on a different engine \(claude\)/);
    expect(got.stdin).toMatch(/trust the actual state \(git and tests\), not the handoff/);
    expect(got.stdin).toMatch(/## Auto snapshot \(runner\)[\s\S]*\+work of the agent/);
    expect(got.stdin).toMatch(/## Original task\nAdd median/);
    expect(fs.readFileSync(path.join(wt(first), '.kityz', 'HANDOFF.md'), 'utf8')).toMatch(new RegExp(`^---\\ntask: ${task.id}\\nagent: dev\\n`));

    const log = g(repo, 'log', '--format=%s|%(trailers:key=Kityz-Engine,valueonly,separator=)', `master..${br(first)}`, '--');
    expect(log.split('\n')).toEqual(['Add median|codex', 'wip(kityz): checkpoint before limit|claude']); // работа обоих движков
    expect(db.tasks.get(task.id)).toMatchObject({ status: 'review', currentEngine: 'codex', engineSwitches: 1, continueFromJob: null, blockedReason: null });
    expect(db.messages.list('dev', 10).map((m) => m.text)).toContain('Dev switches from claude to codex (usage limit) and continues "Add median" from the handoff.');
  });

  it('resume того же движка: сессии нет → в том же запуске новая сессия с промптом продолжения', async () => {
    const repo = gitRepo(path.join(root, 'repo'));
    const dump = path.join(tmp, 'dump.json');
    process.env.FAKE_CLI_DUMP = dump;
    process.env.FAKE_CLI_RESUME_FAIL = '1';
    try {
      await startOrchestrator();
      await once(runner(), 'online');
      const task = await newTask(repo);
      const jobId = startedJob(db, task.id, 'claude', 'home-pc');
      app!.runners.send('home-pc', {
        type: 'job.start', jobId, taskId: task.id, engine: 'claude', workdir: 'worktree', access: 'write', repoPath: repo, branch: 'kityz/t-resume',
        prompt: 'FULL CONTINUATION PROMPT', systemPrompt: '', maxTurns: 5, handoff: '---\ntask: x\n---\n## Goal\ng', resume: { sessionId: 'old-session', prompt: 'short resume note' },
      });
      const j = await finished(jobId);
      expect(j.status).toBe('done');
      expect(j.events.map((e: { event: { type: string; text?: string } }) => e.event.text).filter(Boolean)).toContain('resume of session old-session failed, starting a new session with the handoff');
      const got = JSON.parse(fs.readFileSync(dump, 'utf8'));
      expect(got.args).not.toContain('--resume'); // второй вызов — новая сессия
      expect(got.stdin).toBe('FULL CONTINUATION PROMPT');
    } finally {
      delete process.env.FAKE_CLI_RESUME_FAIL;
    }
  });
});
