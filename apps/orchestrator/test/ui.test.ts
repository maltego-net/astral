import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@kityz/core';
import { buildApp, type AppOptions } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';

const APP_TOKEN = 'a'.repeat(32);
const RUNNER_TOKEN = 'h'.repeat(32);
const auth = { authorization: `Bearer ${APP_TOKEN}` };
let app: FastifyInstance;
let db: Db;
afterEach(() => app?.close());

async function start(opts: Partial<AppOptions> = {}) {
  db = openDb(':memory:');
  app = await buildApp({ db, appToken: APP_TOKEN, runnerTokens: { 'home-pc': RUNNER_TOKEN }, webDist: null, ...opts });
  await app.listen({ host: '127.0.0.1', port: 0 });
}
const base = () => `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
const ticket = async () => (await app.inject({ method: 'POST', url: '/api/ui/ticket', headers: auth })).json().ticket as string;

/** Подключение UI: статус рукопожатия и собранные кадры. */
function connect(t?: string) {
  const ws = new WebSocket(`${base()}/ui${t ? `?ticket=${t}` : ''}`);
  const frames: { type: string; data: any }[] = [];
  ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
  const opened = new Promise<number>((res) => {
    ws.once('open', () => res(101));
    ws.once('unexpected-response', (_q, r) => res(r.statusCode!));
  });
  return { ws, frames, opened };
}

describe('/api и /ui', () => {
  it('REST доступен и с префиксом /api', async () => {
    await start();
    expect((await app.inject('/api/health')).json()).toMatchObject({ ok: true });
    expect((await app.inject('/api/tasks')).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/tasks', headers: auth })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/ui/ticket' })).statusCode).toBe(401); // билет — только с токеном
  });

  it('без билета и с чужим билетом — отказ; билет одноразовый', async () => {
    await start();
    expect(await connect().opened).toBe(401);
    expect(await connect('nope').opened).toBe(401);
    const t = await ticket();
    const first = connect(t);
    expect(await first.opened).toBe(101);
    expect(await connect(t).opened).toBe(401);
    first.ws.close();
  });

  it('билет истекает', async () => {
    await start({ ui: { ticketTtlMs: 50 } });
    const t = await ticket();
    await new Promise((r) => setTimeout(r, 100));
    expect(await connect(t).opened).toBe(401);
  });

  it('лимит одновременных UI-соединений', async () => {
    await start({ ui: { maxClients: 2 } });
    const a = connect(await ticket());
    const b = connect(await ticket());
    expect([await a.opened, await b.opened]).toEqual([101, 101]);
    expect(await connect(await ticket()).opened).toBe(503);
    a.ws.close();
    b.ws.close();
  });

  it('события запуска, итог и сообщения доходят до UI; входящие кадры UI игнорируются; отмена запуска', async () => {
    await start();
    const ui = connect(await ticket());
    await ui.opened;
    ui.ws.send(JSON.stringify({ type: 'job.cancel', jobId: 'x' })); // команды из UI не принимаются

    // раннер-заглушка
    const runner = new WebSocket(`${base()}/runner`, { headers: { authorization: `Bearer ${RUNNER_TOKEN}` } });
    const starts: any[] = [];
    runner.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type.startsWith('job.')) starts.push(m);
    });
    await new Promise((r) => runner.once('open', r));
    runner.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'home-pc', name: 'PC', platform: 'win32', roots: ['D:\\p'], engines: ['claude'] }));
    await expect.poll(() => ui.frames.some((f) => f.type === 'machine.updated' && f.data.online)).toBe(true);

    const { jobId } = (await app.inject({ method: 'POST', url: '/api/agents/life/messages', headers: auth, payload: { text: 'привет' } })).json();
    await expect.poll(() => starts.length).toBe(1);
    runner.send(JSON.stringify({ type: 'job.event', jobId, seq: 0, at: new Date().toISOString(), event: { type: 'thinking' } }));
    await expect.poll(() => ui.frames.find((f) => f.type === 'job.event')?.data).toMatchObject({ jobId, seq: 0, event: { type: 'thinking' } });
    expect(ui.frames.some((f) => f.type === 'agent.updated' && f.data.id === 'life' && f.data.state === 'working')).toBe(true);

    expect((await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/cancel`, headers: auth })).statusCode).toBe(202);
    await expect.poll(() => starts.at(-1)).toEqual({ type: 'job.cancel', jobId });

    runner.send(JSON.stringify({ type: 'job.finished', jobId, status: 'done', summary: 'Привет!' }));
    await expect.poll(() => ui.frames.some((f) => f.type === 'message.created' && f.data.author === 'life' && f.data.text === 'Привет!')).toBe(true);
    expect(ui.frames.some((f) => f.type === 'job.updated' && f.data.status === 'done')).toBe(true);
    expect((await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/cancel`, headers: auth })).statusCode).toBe(409); // уже завершён
    runner.close();
    ui.ws.close();
  });
});
