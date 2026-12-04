// Настоящие оркестратор + раннер + CLI. Тратит лимиты, поэтому только по запросу:
//   KITYZ_E2E=1 npx vitest run e2e
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@kityz/orchestrator/app';
import { openDb } from '@kityz/orchestrator/db';
import { startRunner, type Runner } from '../src/runner.ts';

const SANDBOX = process.env.SANDBOX ?? path.resolve(import.meta.dirname, '../../../../crew-sandbox');
const APP = 'a'.repeat(32);
const RUNNER = 'h'.repeat(32);
const auth = { authorization: `Bearer ${APP}` };

describe.skipIf(!process.env.KITYZ_E2E)('e2e: персоны на настоящих движках', () => {
  let app: FastifyInstance;
  let runner: Runner;
  let tmp: string;
  let repo: string;

  beforeAll(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-e2e-')));
    repo = path.join(tmp, 'root', 'crew-sandbox');
    execFileSync('git', ['clone', '-q', SANDBOX, repo]);
    app = await buildApp({ db: openDb(':memory:'), appToken: APP, runnerTokens: { 'home-pc': RUNNER } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    runner = startRunner({
      url: `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/runner`,
      token: RUNNER,
      machineId: 'home-pc',
      name: 'e2e',
      roots: [path.join(tmp, 'root')],
      engines: ['claude', 'codex'],
      worktreesDir: path.join(tmp, 'worktrees'),
      runsDir: path.join(tmp, 'runs'),
      scratchDir: path.join(tmp, 'scratch'),
      log: () => {},
    });
    await new Promise<void>((r) => runner.once('online', () => r()));
  });
  afterAll(async () => {
    await runner?.stop();
    await app?.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  const job = async (id: string) => (await app.inject({ url: `/jobs/${id}`, headers: auth })).json();
  const finished = async (id: string) => {
    await expect.poll(async () => (await job(id)).status, { timeout: 540_000, interval: 2_000 }).toMatch(/^(done|failed|cancelled|limit)$/);
    return job(id);
  };

  it('Life отвечает в чате', { timeout: 600_000 }, async () => {
    const res = await app.inject({ method: 'POST', url: '/agents/life/messages', headers: auth, payload: { text: 'Привет, что ты умеешь?' } });
    expect(res.statusCode).toBe(202);
    expect(await finished(res.json().jobId)).toMatchObject({ status: 'done' });
    const msgs = (await app.inject({ url: '/agents/life/messages', headers: auth })).json();
    expect(msgs.at(-1).author).toBe('life');
    expect(msgs.at(-1).text).toMatch(/[а-яё]/i); // ответила по-русски
  });

  it('Dev спрашивает через ask_boss, получает ответ и продолжает', { timeout: 600_000 }, async () => {
    const task = (await app.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'Add a sign() helper', details: 'Before writing code, ask the owner with ask_boss whether sign(0) should return 0 or throw (options: "return 0", "throw"). Then implement exactly that in src/math.js with a test.', assignee: 'dev', target: { machineId: 'home-pc', repoPath: repo } } })).json();
    const run = await app.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth });
    // «владелец»: ждём вопрос и отвечаем
    let q: { id: string; text: string } | undefined;
    await expect.poll(async () => (q = (await app.inject({ url: '/approvals?status=pending', headers: auth })).json()[0]), { timeout: 300_000, interval: 2_000 }).toBeTruthy();
    expect(q!.text).toMatch(/sign\(0\)/);
    await app.inject({ method: 'POST', url: `/approvals/${q!.id}/answer`, headers: auth, payload: { answer: 'return 0' } });
    const j = await finished(run.json().id);
    expect(j, j.error).toMatchObject({ status: 'done' });
    expect(j.events.some((e: { event: { type: string } }) => e.event.type === 'waiting_for_user')).toBe(true);
  });

  it.each(['claude', 'codex'] as const)('изоляция на %s: агент видит только инструменты team, моих MCP и скиллов нет', { timeout: 600_000 }, async (engine) => {
    const task = (await app.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'List your tools', details: 'Do not change any files. Reply with the exact names of every MCP tool you can call and every skill you have, one per line, nothing else.', assignee: 'dev', target: { machineId: 'home-pc', repoPath: repo } } })).json();
    const run = await app.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth, payload: { engine } });
    const j = await finished(run.json().id);
    expect(j, j.error).toMatchObject({ status: 'done' });
    expect(j.summary).toMatch(/ask_boss/);
    expect(j.summary).not.toMatch(/notion|humanizer|remotion|graphify|gmail|calendar/i);
  });

  it('Dev: подзадача, факт в память, вопрос мне; в следующем запуске recall находит факт', { timeout: 900_000 }, async () => {
    const task = (await app.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'Prepare clamp() helper', details: 'Do these steps with the team tools, in order: 1) create_task for yourself titled "Docs for clamp()"; 2) remember the fact "math helpers live in src/math.js" with tag project; 3) ask_boss whether clamp should accept min > max (options: "swap", "throw"). Then stop and report the answer. Do not write code.', assignee: 'dev', target: { machineId: 'home-pc', repoPath: repo } } })).json();
    const run = await app.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth });
    let q: { id: string } | undefined;
    await expect.poll(async () => (q = (await app.inject({ url: '/approvals?status=pending', headers: auth })).json()[0]), { timeout: 300_000, interval: 2_000 }).toBeTruthy();
    await app.inject({ method: 'POST', url: `/approvals/${q!.id}/answer`, headers: auth, payload: { answer: 'throw' } });
    const j = await finished(run.json().id);
    expect(j, j.error).toMatchObject({ status: 'done' });
    expect((await app.inject({ url: '/tasks', headers: auth })).json().some((t: { title: string; parentId: string }) => /clamp/i.test(t.title) && t.parentId === task.id)).toBe(true);
    expect((await app.inject({ url: '/agents/dev/memories?q=math', headers: auth })).json()).toHaveLength(1);

    const next = (await app.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'Where do math helpers live?', details: 'Answer using recall only, in one line. Do not read files.', assignee: 'dev', target: { machineId: 'home-pc', repoPath: repo } } })).json();
    const j2 = await finished((await app.inject({ method: 'POST', url: `/tasks/${next.id}/run`, headers: auth })).json().id);
    expect(j2.summary).toMatch(/src\/math\.js/);
  });

  it('Life по фразе добавляет мне todo', { timeout: 600_000 }, async () => {
    const res = await app.inject({ method: 'POST', url: '/agents/life/messages', headers: auth, payload: { text: 'Добавь в мои задачи: купить корм котам' } });
    expect(await finished(res.json().jobId)).toMatchObject({ status: 'done' });
    const tasks = (await app.inject({ url: '/tasks?assignee=me', headers: auth })).json();
    expect(tasks.some((t: { title: string; createdBy: string }) => /корм/i.test(t.title) && t.createdBy === 'life')).toBe(true);
  });

  it('Dev делает задачу из README песочницы и коммитит в свою ветку', { timeout: 600_000 }, async () => {
    const task = (await app.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'Implement median() with tests', details: 'See the TODO in src/math.js. Empty array -> RangeError.', assignee: 'dev', target: { machineId: 'home-pc', repoPath: repo } } })).json();
    const run = await app.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth });
    expect(run.statusCode).toBe(202);
    const j = await finished(run.json().id);
    expect(j, j.error).toMatchObject({ status: 'done', summary: expect.stringMatching(/Committed [0-9a-f]+/) });
    const branch = (await app.inject({ url: `/tasks/${task.id}`, headers: auth })).json().branch;
    expect(execFileSync('git', ['log', '-1', '--format=%an', branch], { cwd: repo }).toString().trim()).toBe('Kityz Agent');
  });

  // Шаг 3.2: npm install — серая зона. Claude спрашивает через approval_prompt, я разрешаю в окне ожидания, он продолжает без перезапуска.
  it('Dev ставит пакет: запрос разрешения → я разрешаю → тот же запуск продолжает и доходит до review', { timeout: 900_000 }, async () => {
    const task = (await app.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'Use is-odd for an isOdd() helper', details: 'Install the npm package is-odd with exactly `npm install is-odd` (if it is refused, stop and say so). Then add isOdd(n) to src/math.js that uses it, with a test. Run npm test.', assignee: 'dev', target: { machineId: 'home-pc', repoPath: repo } } })).json();
    const run = await app.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth });
    // «владелец»: разрешает каждый запрос один раз и записывает, о чём спрашивали
    const asked: { text: string; category: string }[] = [];
    let stop = false;
    const owner = (async () => {
      while (!stop) {
        for (const a of (await app.inject({ url: '/approvals?status=pending', headers: auth })).json() as { id: string; kind: string; text: string; category: string }[]) {
          asked.push({ text: a.text, category: a.category });
          await app.inject({ method: 'POST', url: `/approvals/${a.id}/decide`, headers: auth, payload: { decision: 'approve', scope: 'once' } });
        }
        await new Promise((r) => setTimeout(r, 2_000));
      }
    })();
    let j;
    try {
      j = await finished(run.json().id);
    } finally {
      stop = true;
      await owner;
      const calls = (await app.inject({ url: `/jobs/${run.json().id}/tool-calls`, headers: auth })).json() as { tool: string; input: string; result: string; reason: string }[];
      console.log(`asked:\n${asked.map((a) => `${a.category}: ${a.text}`).join('\n')}\napproval_prompt calls:\n${calls.filter((c) => c.tool === 'approval_prompt').map((c) => `${c.result}: ${c.reason} | ${c.input.slice(0, 120)}`).join('\n')}`);
    }
    expect(asked[0]).toMatchObject({ category: 'network', text: expect.stringMatching(/npm install is-odd/) });
    expect(asked.map((a) => a.category)).toEqual(['network']); // остальное политика решила сама; лишний вопрос = дыра классификатора
    expect(j, j.error).toMatchObject({ status: 'done', summary: expect.stringMatching(/Committed [0-9a-f]+/) });
    expect(j.events.some((e: { event: { type: string } }) => e.event.type === 'needs_approval')).toBe(true);
    expect((await app.inject({ url: `/tasks/${task.id}/jobs`, headers: auth })).json()).toHaveLength(1); // без перезапуска
    const t = (await app.inject({ url: `/tasks/${task.id}`, headers: auth })).json();
    expect(t.status).toBe('review');
    expect(execFileSync('git', ['show', `${t.branch}:package.json`], { cwd: repo }).toString()).toMatch(/"is-odd"/);
  });
});

// Шаг 3.4: Claude упирается в «лимит» посреди задачи (эмуляция: CLI убит после 6 событий-инструментов),
// Codex продолжает в том же worktree с handoff и доделывает. Собранный handoff кладётся в $TMP/kityz-handoff-example.md.
describe.skipIf(!process.env.KITYZ_E2E)('e2e: лимит Claude посреди задачи → Codex продолжает', () => {
  let app: FastifyInstance;
  let runner: Runner;
  let tmp: string;
  let repo: string;

  beforeAll(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-e2e-switch-')));
    repo = path.join(tmp, 'root', 'crew-sandbox');
    execFileSync('git', ['clone', '-q', SANDBOX, repo]);
    app = await buildApp({ db: openDb(':memory:'), appToken: APP, runnerTokens: { 'home-pc': RUNNER }, scheduleTickMs: 2_000 });
    await app.listen({ host: '127.0.0.1', port: 0 });
    runner = startRunner({
      url: `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/runner`,
      token: RUNNER,
      machineId: 'home-pc',
      name: 'e2e',
      roots: [path.join(tmp, 'root')],
      engines: ['claude', 'codex'],
      worktreesDir: path.join(tmp, 'worktrees'),
      runsDir: path.join(tmp, 'runs'),
      scratchDir: path.join(tmp, 'scratch'),
      simulateLimitAfter: 6,
      log: () => {},
    });
    await new Promise<void>((r) => runner.once('online', () => r()));
  });
  afterAll(async () => {
    await runner?.stop();
    await app?.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  it('checkpoint → engine_switched → Codex дочитал handoff и закончил; тесты песочницы зелёные', { timeout: 1_200_000 }, async () => {
    const task = (await app.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'Implement median() with tests', details: 'See the TODO in src/math.js. Empty array -> RangeError. Add tests in test/.', assignee: 'dev', target: { machineId: 'home-pc', repoPath: repo } } })).json();
    expect((await app.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth })).statusCode).toBe(202);
    const jobs = async () => (await app.inject({ url: `/tasks/${task.id}/jobs`, headers: auth })).json() as { id: string; engine: string; status: string; kind: string; checkpoint: unknown }[];
    await expect.poll(async () => (await jobs()).map((j) => j.status).join(','), { timeout: 1_100_000, interval: 3_000 }).toMatch(/^limit,(done|failed)$/);
    const [first, cont] = await jobs();
    expect(first).toMatchObject({ engine: 'claude', status: 'limit' });
    const handoff = (await app.inject({ url: `/tasks/${task.id}/handoff`, headers: auth })).json();
    fs.writeFileSync(path.join(os.tmpdir(), 'kityz-handoff-example.md'), handoff.text ?? '');
    const j = (await app.inject({ url: `/jobs/${cont!.id}`, headers: auth })).json();
    expect(j, j.error).toMatchObject({ engine: 'codex', kind: 'continuation', status: 'done' });
    expect(j.events[0].event).toMatchObject({ type: 'engine_switched', from: 'claude', to: 'codex' });

    const t = (await app.inject({ url: `/tasks/${task.id}`, headers: auth })).json();
    expect(t).toMatchObject({ status: 'review', currentEngine: 'codex' });
    const wt = path.join(tmp, 'worktrees', task.id);
    const engines = execFileSync('git', ['log', '--format=%(trailers:key=Kityz-Engine,valueonly,separator=)', `origin/HEAD..${t.branch}`], { cwd: repo }).toString().trim().split('\n');
    expect(engines).toContain('codex');
    execFileSync('npm', ['test'], { cwd: wt, stdio: 'pipe', shell: true }); // бросит, если тесты красные
  });
});
