import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, RunnerCloseCode } from '@kityz/core';
import { buildApp, type AppOptions } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';

/** Запуск, уже отданный раннеру (минуя очередь). */
function startedJob(db: Db, taskId: string, engine: 'claude' | 'codex', machineId: string): string {
  const id = db.jobs.create({ taskId });
  db.jobs.start(id, engine, machineId);
  return id;
}


const APP_TOKEN = 'a'.repeat(32);
const TOKENS = { 'home-pc': 'h'.repeat(32), 'work-pc': 'w'.repeat(32) };

const hello = (machineId = 'home-pc') => ({
  type: 'hello',
  protocol: PROTOCOL_VERSION,
  machineId,
  name: 'Домашний ПК',
  platform: 'win32',
  roots: ['C:\\work'],
  engines: ['claude', 'codex'],
});

let app: FastifyInstance;
let db: Db;
let url: string;

async function start(opts: Partial<AppOptions> = {}) {
  db = openDb(':memory:');
  app = await buildApp({ db, appToken: APP_TOKEN, runnerTokens: TOKENS, helloTimeoutMs: 200, ...opts });
  await app.listen({ host: '127.0.0.1', port: 0 });
  url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/runner`;
}
afterEach(() => app.close());

const connect = (token: string) => new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
const closed = (ws: WebSocket) => new Promise<number>((res) => ws.on('close', (code) => res(code)));
const nextMessage = (ws: WebSocket) => new Promise<any>((res) => ws.once('message', (d) => res(JSON.parse(d.toString()))));
const opened = (ws: WebSocket) => new Promise<void>((res) => ws.on('open', () => res()));

/** Подключиться валидным раннером и дождаться welcome. */
async function online(machineId = 'home-pc') {
  const ws = connect(TOKENS[machineId as keyof typeof TOKENS]);
  await opened(ws);
  const welcome = nextMessage(ws);
  ws.send(JSON.stringify(hello(machineId)));
  expect(await welcome).toEqual({ type: 'welcome', protocol: PROTOCOL_VERSION });
  return ws;
}

const machines = async () => (await app.inject({ url: '/machines', headers: { authorization: `Bearer ${APP_TOKEN}` } })).json();

describe('WebSocket /runner', () => {
  it('неверный токен → 401 на рукопожатии', async () => {
    await start();
    const ws = connect('x'.repeat(32));
    const status = await new Promise<number>((res) => ws.on('unexpected-response', (_q, r) => res(r.statusCode!)));
    expect(status).toBe(401);
  });

  it('нет hello вовремя → закрытие helloTimeout', async () => {
    await start();
    expect(await closed(connect(TOKENS['home-pc']))).toBe(RunnerCloseCode.helloTimeout);
  });

  it('hello с чужим machineId → закрытие machineMismatch', async () => {
    await start();
    const ws = connect(TOKENS['home-pc']);
    await opened(ws);
    ws.send(JSON.stringify(hello('work-pc')));
    expect(await closed(ws)).toBe(RunnerCloseCode.machineMismatch);
    expect(await machines()).toEqual([]);
  });

  it('первым пришёл не hello → закрытие protocolError', async () => {
    await start();
    const ws = connect(TOKENS['home-pc']);
    await opened(ws);
    ws.send(JSON.stringify({ type: 'pong', nonce: 'x' }));
    expect(await closed(ws)).toBe(RunnerCloseCode.protocolError);
  });

  it('валидный hello → машина online; отключилась → offline', async () => {
    await start();
    const ws = await online();
    expect(await machines()).toMatchObject([{ id: 'home-pc', online: true, roots: ['C:\\work'], engines: ['claude', 'codex'] }]);
    ws.close();
    await closed(ws);
    await expect.poll(async () => (await machines())[0].online).toBe(false);
  });

  it('повторное подключение той же машины закрывает старое, машина остаётся online', async () => {
    await start();
    const first = await online();
    const firstClosed = closed(first);
    await online();
    expect(await firstClosed).toBe(RunnerCloseCode.replaced);
    expect((await machines())[0].online).toBe(true);
  });

  it('дубликат seq не создаёт второе событие; job.finished обновляет запуск', async () => {
    await start();
    const task = db.tasks.create({ title: 'Тест', assignee: 'dev' });
    const jobId = startedJob(db, task.id, 'claude', 'home-pc');
    const ws = await online();
    const ev = { type: 'job.event', jobId, seq: 0, at: '2026-09-30T12:00:00+02:00', event: { type: 'thinking' } };
    ws.send(JSON.stringify(ev));
    ws.send(JSON.stringify(ev));
    ws.send(JSON.stringify({ type: 'job.finished', jobId, status: 'done', summary: 'ok' }));
    // кадры обрабатываются по порядку: раз запуск завершён, оба события уже прошли
    await expect.poll(() => db.jobs.get(jobId)?.status).toBe('done');
    expect(db.events.count(jobId)).toBe(1);
    expect(db.events.add(jobId, 0, ev.at, { type: 'thinking' })).toBe(false); // сам INSERT не падает на дубликате
  });

  it('hello после перезапуска раннера: running-запуски вне activeJobs → failed «runner restarted»', async () => {
    await start();
    const task = db.tasks.create({ title: 'Тест', assignee: 'dev' });
    db.settings.set('paused', '1'); // запуск в очереди планировщик не трогает
    const job = (machineId: string, running: boolean) => (running ? startedJob(db, task.id, 'claude', machineId) : db.jobs.create({ taskId: task.id }));
    const alive = job('home-pc', true);
    const lost = job('home-pc', true);
    const queued = job('home-pc', false);
    const otherMachine = job('work-pc', true);

    const ws = connect(TOKENS['home-pc']);
    await opened(ws);
    const welcome = nextMessage(ws);
    ws.send(JSON.stringify({ ...hello(), activeJobs: [alive] }));
    await welcome;

    expect(db.jobs.get(alive)?.status).toBe('running');
    expect(db.jobs.get(lost)).toMatchObject({ status: 'failed', error: 'runner restarted' });
    expect(db.jobs.get(queued)?.status).toBe('queued');
    expect(db.jobs.get(otherMachine)?.status).toBe('running');
  });

  it('job.finished с rawTail → хвост вывода в engine_raw', async () => {
    await start();
    const task = db.tasks.create({ title: 'Тест', assignee: 'dev' });
    const jobId = startedJob(db, task.id, 'codex', 'home-pc');
    const ws = await online();
    ws.send(JSON.stringify({ type: 'job.finished', jobId, status: 'limit', error: 'usage limit', exitCode: 1, rawTail: 'line 1\nYou hit your usage limit' }));
    await expect.poll(() => db.jobs.get(jobId)?.status).toBe('limit');
    expect(db.engineRaw.list(jobId)).toMatchObject([{ engine: 'codex', exitCode: 1, tail: 'line 1\nYou hit your usage limit' }]);
  });

  it('событие для запуска чужой машины отбрасывается', async () => {
    await start();
    const task = db.tasks.create({ title: 'Тест', assignee: 'dev' });
    const jobId = startedJob(db, task.id, 'claude', 'work-pc');
    const ws = await online('home-pc');
    ws.send(JSON.stringify({ type: 'job.finished', jobId, status: 'done' }));
    ws.send(JSON.stringify({ type: 'job.event', jobId, seq: 0, at: '2026-09-30T12:00:00+02:00', event: { type: 'thinking' } }));
    await new Promise((r) => setTimeout(r, 100));
    expect(db.jobs.get(jobId)?.status).toBe('running');
    expect(db.events.count(jobId)).toBe(0);
  });

  it('невалидные кадры отбрасываются, больше 10 подряд → закрытие', async () => {
    await start();
    const ws = await online();
    const done = closed(ws);
    for (let i = 0; i < 10; i++) ws.send('{nope');
    ws.send(JSON.stringify({ type: 'pong', nonce: 'x' })); // валидный кадр сбрасывает счётчик
    for (let i = 0; i < 10; i++) ws.send(JSON.stringify({ type: 'shell', cmd: 'rm -rf /' }));
    await new Promise((r) => setTimeout(r, 100));
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.send('{nope');
    expect(await done).toBe(RunnerCloseCode.protocolError);
  });

  it('раннер отвечает на ping → соединение живёт', async () => {
    await start({ pingIntervalMs: 30 });
    const ws = await online();
    let pings = 0;
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'ping') (pings++, ws.send(JSON.stringify({ type: 'pong', nonce: m.nonce })));
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(pings).toBeGreaterThanOrEqual(3);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect((await machines())[0].online).toBe(true);
  });

  it('нет pong → закрытие pingTimeout и машина offline', async () => {
    await start({ pingIntervalMs: 50 });
    const ws = await online(); // на ping не отвечаем
    expect(await closed(ws)).toBe(RunnerCloseCode.pingTimeout);
    expect((await machines())[0].online).toBe(false);
  });
});
