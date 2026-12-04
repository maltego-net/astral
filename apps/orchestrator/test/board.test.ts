// Доска (шаг 3.2): review → «Принять» / «Вернуть», подзадачи, отмена, push по кнопке, diff-статистика — на поддельном раннере.
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@kityz/core';
import { buildApp } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';

const APP = 'a'.repeat(32);
const RUNNER = 'h'.repeat(32);
const auth = { authorization: `Bearer ${APP}` };
let app: FastifyInstance;
let db: Db;
let runner: WebSocket;
let got: any[];
afterEach(async () => {
  runner?.close();
  await app?.close();
});

async function start() {
  db = openDb(':memory:');
  got = [];
  app = await buildApp({ db, appToken: APP, runnerTokens: { 'home-pc': RUNNER }, webDist: null, reminderTickMs: 0, scheduleTickMs: 0 });
  await app.listen({ host: '127.0.0.1', port: 0 });
  runner = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/runner`, { headers: { authorization: `Bearer ${RUNNER}` } });
  runner.on('message', (d) => {
    const m = JSON.parse(d.toString());
    got.push(m);
    if (m.type === 'branch.stat') runner.send(JSON.stringify({ type: 'branch.stat', requestId: m.requestId, ok: true, stat: ` src/math.js | 12 ++++\n 1 file changed (${m.branch})` }));
  });
  await new Promise((r) => runner.once('open', r));
  const welcome = new Promise((r) => runner.once('message', r));
  runner.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'home-pc', name: 'PC', platform: 'win32', roots: ['D:\\p'], engines: ['claude', 'codex'] }));
  await welcome;
}
const call = (method: string, url: string, payload?: object) => app.inject({ method: method as 'GET', url: `/api${url}`, headers: auth, ...(payload && { payload }) });
const newTask = async (payload: object = {}) => (await call('POST', '/tasks', { title: 'Add median()', assignee: 'dev', target: { machineId: 'home-pc', repoPath: 'D:\\p\\sandbox' }, ...payload })).json() as { id: string };
const starts = () => got.filter((m) => m.type === 'job.start');
async function runToReview(taskId: string) {
  const n = starts().length;
  await call('POST', `/tasks/${taskId}/run`);
  await expect.poll(() => starts().length).toBeGreaterThan(n);
  const s = starts().at(-1);
  runner.send(JSON.stringify({ type: 'job.finished', jobId: s.jobId, status: 'done', summary: 'Added median().\n\nCommitted abc1234 to kityz/x.' }));
  await expect.poll(() => db.tasks.get(taskId)?.status).toBe('review');
  return s;
}

describe('доска', () => {
  it('«Вернуть» с комментарием: только из review, новый запуск в той же ветке с комментарием в промпте, сообщение в треде', async () => {
    await start();
    const task = await newTask();
    expect((await call('POST', `/tasks/${task.id}/return`, { comment: 'x' })).statusCode).toBe(409); // ещё в backlog
    const first = await runToReview(task.id);
    const r = await call('POST', `/tasks/${task.id}/return`, { comment: 'Пустой массив должен бросать RangeError' });
    expect(r.statusCode).toBe(202);
    await expect.poll(() => starts().length).toBe(2);
    const again = starts().at(-1);
    expect(again.branch).toBe(first.branch);
    expect(again.prompt).toMatch(/returned the task with this comment:\nПустой массив должен бросать RangeError[\s\S]*## Original task\nAdd median\(\)/);
    expect(db.jobs.get(again.jobId)!.note).toBe('Пустой массив должен бросать RangeError');
    expect(db.tasks.get(task.id)!.status).toBe('in_progress');
    expect((await call('GET', `/tasks/${task.id}/messages`)).json()).toMatchObject([{ author: 'dev' }, { author: 'me', text: 'Returned "Add median()": Пустой массив должен бросать RangeError' }]);
  });

  it('«Принять» → done; «Запушить» — ветка задачи раннеру; без коммита — 409', async () => {
    await start();
    const task = await newTask();
    expect((await call('POST', `/tasks/${task.id}/push`)).statusCode).toBe(409);
    const s = await runToReview(task.id);
    expect((await call('PATCH', `/tasks/${task.id}`, { status: 'done' })).json().status).toBe('done');
    expect((await call('POST', `/tasks/${task.id}/push`)).statusCode).toBe(202);
    await expect.poll(() => got.find((m) => m.type === 'branch.push')).toMatchObject({ jobId: s.jobId, branch: s.branch, repoPath: 'D:\\p\\sandbox' });
  });

  it('подзадачи: все done → родитель сам на review; отменённые не мешают', async () => {
    await start();
    const epic = await newTask({ title: 'Epic' });
    const [a, b, c] = [await newTask({ title: 'A', parentId: epic.id }), await newTask({ title: 'B', parentId: epic.id }), await newTask({ title: 'C', parentId: epic.id })];
    await call('PATCH', `/tasks/${epic.id}`, { status: 'in_progress' });
    await call('PATCH', `/tasks/${a.id}`, { status: 'done' });
    await call('PATCH', `/tasks/${c.id}`, { status: 'cancelled' });
    expect(db.tasks.get(epic.id)!.status).toBe('in_progress');
    await call('PATCH', `/tasks/${b.id}`, { status: 'done' });
    expect(db.tasks.get(epic.id)!.status).toBe('review');
  });

  it('отмена задачи снимает запуск из очереди', async () => {
    await start();
    await call('POST', '/control/pause');
    const task = await newTask();
    const job = (await call('POST', `/tasks/${task.id}/run`)).json();
    expect(db.jobs.get(job.id)!.status).toBe('queued');
    await call('PATCH', `/tasks/${task.id}`, { status: 'cancelled' });
    expect(db.jobs.get(job.id)!.status).toBe('cancelled');
  });

  it('diff-статистика ветки — от раннера; до первого запуска — 409', async () => {
    await start();
    const task = await newTask();
    expect((await call('GET', `/tasks/${task.id}/diffstat`)).statusCode).toBe(409);
    const s = await runToReview(task.id);
    expect((await call('GET', `/tasks/${task.id}/diffstat`)).json()).toEqual({ branch: s.branch, stat: ` src/math.js | 12 ++++\n 1 file changed (${s.branch})` });
  });
});

describe('отложенный старт', () => {
  it('задача с startAt стоит до своего времени, потом встаёт в очередь один раз; отменённая не стартует', async () => {
    await start();
    const at = Date.now() + 30 * 60_000;
    const task = await newTask({ startAt: new Date(at).toISOString() });
    const cancelled = await newTask({ title: 'Never', startAt: new Date(at).toISOString() });
    await call('PATCH', `/tasks/${cancelled.id}`, { status: 'cancelled' });
    app.startScheduled(at - 60_000);
    expect(db.jobs.byTask(task.id)).toEqual([]);
    app.startScheduled(at + 1_000);
    expect(db.jobs.byTask(task.id)).toHaveLength(1);
    expect(db.tasks.get(task.id)?.startAt).toBeNull();
    await expect.poll(() => starts().some((s) => s.taskId === task.id || s.jobId === db.jobs.byTask(task.id)[0]?.id)).toBe(true);
    app.startScheduled(at + 60_000);
    expect(db.jobs.byTask(task.id)).toHaveLength(1);
    expect(db.jobs.byTask(cancelled.id)).toEqual([]);
    expect((await call('POST', '/tasks', { title: 'x', assignee: 'dev', startAt: 'tomorrow' })).statusCode).toBe(400);
  });
});
