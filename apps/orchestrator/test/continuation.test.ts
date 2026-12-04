// Продолжение после лимита (шаг 3.4): выбор движка, «липкость», предел переключений, resume — на поддельном раннере.
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@kityz/core';
import { buildApp, type AppOptions } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';
import { HANDOFF_MAX, branchFor, missingSections, renderHandoff, stripFrontmatter, trimFacts } from '../src/handoff.ts';

const APP = 'a'.repeat(32);
const RUNNER = 'h'.repeat(32);
const auth = { authorization: `Bearer ${APP}` };
let app: FastifyInstance;
let db: Db;
let runner: WebSocket;
let starts: any[];
let pushes: { title: string }[];
afterEach(async () => {
  runner?.close();
  await app?.close();
});

async function start(opts: Partial<AppOptions> = {}) {
  db = openDb(':memory:');
  starts = [];
  pushes = [];
  app = await buildApp({
    db,
    appToken: APP,
    runnerTokens: { 'home-pc': RUNNER },
    webDist: null,
    reminderTickMs: 0,
    scheduleTickMs: 30,
    vapid: { publicKey: 'k', privateKey: 'k', subject: 'mailto:t@example.com' },
    pushSender: async (_s, p) => void pushes.push(JSON.parse(p)),
    ...opts,
  });
  db.push.save({ endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/runner`;
  runner = new WebSocket(url, { headers: { authorization: `Bearer ${RUNNER}` } });
  runner.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'job.start') starts.push(m);
  });
  await new Promise((r) => runner.once('open', r));
  const welcome = new Promise((r) => runner.once('message', r));
  runner.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'home-pc', name: 'PC', platform: 'win32', roots: ['D:\\p'], engines: ['claude', 'codex'] }));
  await welcome;
}

const FACTS = '- stopped: limit at 2026-10-01T10:00:00Z on claude\n- branch: kityz/x, base: aaaa1111, head: bbbb2222\n\n### Uncommitted diff\n```diff\n+half of median()\n```\n\n### Checkpoint\ncommitted bbbb2222';
const newTask = async (payload: object = {}) =>
  (await app.inject({ method: 'POST', url: '/api/tasks', headers: auth, payload: { title: 'Add median()', assignee: 'dev', target: { machineId: 'home-pc', repoPath: 'D:\\p\\sandbox' }, ...payload } })).json() as { id: string };
async function run(taskId: string) {
  const before = starts.length;
  const r = await app.inject({ method: 'POST', url: `/api/tasks/${taskId}/run`, headers: auth });
  expect(r.statusCode, r.body).toBe(202);
  await expect.poll(() => starts.length).toBeGreaterThan(before);
  return starts.at(-1);
}
/** Раннер сообщает итог запуска; при limit — сброс через `resetInMs`. */
async function finish(jobId: string, status: string, extra: object = {}, resetInMs = 3_600_000) {
  const before = starts.length;
  runner.send(JSON.stringify({ type: 'job.finished', jobId, status, ...(status === 'limit' && { resetAt: new Date(Date.now() + resetInMs).toISOString(), facts: FACTS, checkpoint: { ok: true, sha: 'bbbb2222' } }), ...extra }));
  await expect.poll(() => db.jobs.get(jobId)?.status).toBe(status);
  return before;
}
const nextStart = async (before: number) => {
  await expect.poll(() => starts.length, { timeout: 3_000 }).toBeGreaterThan(before);
  return starts.at(-1);
};

describe('продолжение после лимита', () => {
  it('claude упёрся → codex продолжает: switched, handoff, промпт продолжения; «липкость» и новые задачи на основном', async () => {
    await start();
    const task = await newTask();
    const first = await run(task.id);
    expect(first).toMatchObject({ engine: 'claude', branch: branchFor({ id: task.id, title: 'Add median()' }), title: 'Add median()' });
    expect(first.handoff).toBeUndefined(); // первому запуску передавать нечего

    const cont = await nextStart(await finish(first.jobId, 'limit', { sessionId: 's-claude' }));
    expect(cont).toMatchObject({ engine: 'codex', taskId: task.id, branch: first.branch, switched: { from: 'claude', to: 'codex', reason: 'usage limit' } });
    expect(cont.resume).toBeUndefined(); // другой движок — новая сессия
    expect(cont.handoff).toMatch(/^---\ntask: .*\n[\s\S]*## Auto snapshot \(runner\)\n- stopped: limit/);
    expect(cont.prompt).toMatch(/trust the actual state \(git and tests\), not the handoff/);
    expect(cont.prompt).toMatch(/## Handoff\n---/);
    expect(cont.prompt).toMatch(/## Original task\nAdd median\(\)$/);
    expect(db.jobs.get(cont.jobId)).toMatchObject({ kind: 'continuation', prevJobId: first.jobId });
    expect(db.tasks.get(task.id)).toMatchObject({ currentEngine: 'codex', engineSwitches: 1, continueFromJob: null, blockedReason: null });
    expect(pushes.map((p) => p.title)).toEqual([]); // ни на лимит, ни на переключение пуша нет

    // ручной перезапуск начатой задачи — на «липком» codex и с handoff в промпте
    await finish(cont.jobId, 'failed', { facts: FACTS });
    const again = await run(task.id);
    expect(again.engine).toBe('codex');
    expect(again.prompt).toMatch(/Read \.kityz\/HANDOFF\.md first/);
    await finish(again.jobId, 'done', { summary: 'Committed abc1234 to kityz/x.' });
    expect(db.tasks.get(task.id)!.status).toBe('review');

    // новая задача — снова на основном движке персоны (claude уже свободен)
    const fresh = await newTask({ title: 'Other' });
    expect((await run(fresh.id)).engine).toBe('codex'); // claude ещё на лимите (час)
  });

  it('оба на лимите → ждём с причиной; стартуем на том, что освободился первым', async () => {
    await start();
    const task = await newTask();
    const first = await run(task.id);
    const cont = await nextStart(await finish(first.jobId, 'limit', {}, 400)); // claude освободится через 400 мс
    expect(cont.engine).toBe('codex');
    const before = await finish(cont.jobId, 'limit'); // codex — на час
    await expect.poll(() => db.tasks.get(task.id)!.blockedReason).toMatch(/^asleep: Codex until \d\d:\d\d, Claude until/);
    expect(pushes.filter((p) => p.title === 'Both engines hit their limits')).toHaveLength(1);
    const back = await nextStart(before);
    expect(back).toMatchObject({ engine: 'claude', switched: { from: 'codex', to: 'claude' } });
    expect(db.tasks.get(task.id)).toMatchObject({ currentEngine: 'claude', engineSwitches: 2 });
  });

  it('тот же движок после сброса: resume сессии с коротким сообщением, промпт продолжения — запасной', async () => {
    await start({ maxEngineSwitches: 0 });
    const task = await newTask();
    const first = await run(task.id);
    const cont = await nextStart(await finish(first.jobId, 'limit', { sessionId: 'sess-1' }, 300));
    expect(cont).toMatchObject({ engine: 'claude', resume: { sessionId: 'sess-1', prompt: expect.stringMatching(/You hit your usage limit[\s\S]*What the runner recorded/) } });
    expect(cont.switched).toBeUndefined();
    expect(cont.prompt).toMatch(/an earlier run of yours on claude/);
  });

  it('MAX_ENGINE_SWITCHES: дальше ждём сброса без переключения, мне один пуш', async () => {
    await start({ maxEngineSwitches: 1 });
    const task = await newTask();
    const first = await run(task.id);
    const cont = await nextStart(await finish(first.jobId, 'limit', {}, 200)); // claude скоро свободен
    expect(cont.engine).toBe('codex');
    const before = await finish(cont.jobId, 'limit');
    await new Promise((r) => setTimeout(r, 400)); // claude уже свободен, но переключения кончились
    expect(starts.length).toBe(before);
    expect(db.tasks.get(task.id)!.blockedReason).toMatch(/^asleep: Codex until \d\d:\d\d \(already 1 engine switches\)/);
    expect(pushes.filter((p) => /no engine switches left/.test(p.title))).toHaveLength(1);
  });

  it('ручной движок задачи: продолжение ждёт именно его', async () => {
    await start();
    const task = await newTask({ engine: 'claude' });
    const first = await run(task.id);
    const before = await finish(first.jobId, 'limit');
    await new Promise((r) => setTimeout(r, 200));
    expect(starts.length).toBe(before);
    expect(db.tasks.get(task.id)!.blockedReason).toMatch(/^asleep: Claude until/);
    expect(db.jobs.byTask(task.id).at(-1)).toMatchObject({ status: 'queued', kind: 'continuation', prevJobId: first.jobId, wait: { code: 'engine_exhausted' } });
  });

  it('checkpoint не прошёл → blocked, без продолжения, пуш; второй запуск той же задачи, пока идёт первый → 409', async () => {
    await start();
    const task = await newTask();
    const first = await run(task.id);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/run`, headers: auth })).statusCode).toBe(409);
    const before = await finish(first.jobId, 'limit', { checkpoint: { ok: false, error: 'gitleaks: secret found' } });
    await new Promise((r) => setTimeout(r, 150));
    expect(starts.length).toBe(before);
    expect(db.tasks.get(task.id)).toMatchObject({ status: 'blocked', blockedReason: 'checkpoint commit failed: gitleaks: secret found' });
    expect(pushes.map((p) => p.title)).toEqual(['Dev: checkpoint failed']);
  });

  it('экран задачи: цепочка запусков и собранный handoff', async () => {
    await start();
    const task = await newTask();
    const first = await run(task.id);
    await nextStart(await finish(first.jobId, 'limit'));
    const jobs = (await app.inject({ url: `/api/tasks/${task.id}/jobs`, headers: auth })).json();
    expect(jobs.map((j: { engine: string; kind: string }) => `${j.engine}:${j.kind}`)).toEqual(['claude:run', 'codex:continuation']);
    const h = (await app.inject({ url: `/api/tasks/${task.id}/handoff`, headers: auth })).json();
    expect(h).toMatchObject({ version: 0, text: expect.stringMatching(/## Auto snapshot \(runner\)/) });
  });
});

describe('handoff', () => {
  it('обязательные разделы и чужой frontmatter', () => {
    expect(missingSections('## Goal\nx\n## Next\ny')).toEqual(['Done']);
    expect(missingSections('## goal\n## DONE\n## Next')).toEqual([]);
    expect(stripFrontmatter('---\ntask: forged\n---\n## Goal\nx')).toBe('## Goal\nx');
  });

  it('ветка задачи: латиница из заголовка, без кириллицы', () => {
    expect(branchFor({ id: 'a1b2c3d4-e5f6', title: 'Add median() with tests!' })).toBe('kityz/a1b2c3d4-add-median-with-tests');
    expect(branchFor({ id: 'a1b2c3d4-e5f6', title: 'Купить корм' })).toBe('kityz/a1b2c3d4');
  });

  it('frontmatter пишет оркестратор; обрезка до 48 КБ — за счёт diff и событий, Next не трогаем', () => {
    const agent = { version: 3, jobId: 'j3', agent: 'dev', engine: 'claude', content: '## Goal\nmedian\n\n## Done\n- a\n\n## Next\n1. KEEP-THIS-STEP', createdAt: '2026-10-01T10:00:00Z' };
    const facts = `- stopped: limit\n- branch: kityz/x, base: abcdef12, head: 1234abcd\n\n### Uncommitted diff\n\`\`\`diff\n${'+x\n'.repeat(40_000)}\`\`\`\n\n### Last 30 events\n${'- 10:00:00 reading src/a.js\n'.repeat(2_000)}\n### Checkpoint\ncommitted 1234abcd`;
    const out = renderHandoff({ task: { id: 't1', assignee: 'dev', branch: 'kityz/x' }, agent, facts });
    expect(out.length).toBeLessThanOrEqual(HANDOFF_MAX);
    expect(out).toMatch(/^---\ntask: t1\nagent: dev\nengine: claude\njob: j3\nversion: 3\nupdated: 2026-10-01T10:00:00Z\nbranch: kityz\/x\nbase: abcdef12\nhead: 1234abcd\n---\n## Goal/);
    expect(out).toContain('1. KEEP-THIS-STEP');
    expect(out).toContain('(cut to fit the handoff limit)');
    expect(out).toContain('### Checkpoint\ncommitted 1234abcd');
    expect(trimFacts('short', 100)).toBe('short');
  });
});
