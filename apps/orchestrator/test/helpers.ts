// Оркестратор на поддельном раннере: общие хелперы тестов очереди и сессий.
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@kityz/core';
import { buildApp, type AppOptions } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';

const APP = 'a'.repeat(32);
const RUNNER = 'h'.repeat(32);
const auth = { authorization: `Bearer ${APP}` };
export let app: FastifyInstance | undefined;
export let db: Db;
export let runner: WebSocket | undefined;
export let starts: any[];
export let cancels: string[];
export let pushes: { title: string; body: string }[];

export async function close() {
  runner?.close();
  await app?.close();
  app = runner = undefined;
}

export async function start(opts: Partial<AppOptions> = {}, file = ':memory:') {
  db = openDb(file);
  starts = [];
  cancels = [];
  pushes = [];
  app = await buildApp({
    db,
    appToken: APP,
    runnerTokens: { 'home-pc': RUNNER },
    webDist: null,
    reminderTickMs: 0,
    scheduleTickMs: 50,
    vapid: { publicKey: 'k', privateKey: 'k', subject: 'mailto:t@example.com' },
    pushSender: async (_s, p) => void pushes.push(JSON.parse(p)),
    ...opts,
  });
  db.push.save({ endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } });
  await app.listen({ host: '127.0.0.1', port: 0 });
}

/** `hello` — поля кадра поверх умолчаний: платформа, корни, activeJobs. */
export async function connect(engines = ['claude', 'codex'], hello: object = {}) {
  runner = new WebSocket(`ws://127.0.0.1:${(app!.server.address() as AddressInfo).port}/runner`, { headers: { authorization: `Bearer ${RUNNER}` } });
  runner.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'job.start') starts.push(m);
    if (m.type === 'job.cancel') cancels.push(m.jobId);
  });
  await new Promise((r) => runner!.once('open', r));
  const welcome = new Promise((r) => runner!.once('message', r));
  runner.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'home-pc', name: 'PC', platform: 'win32', roots: ['D:\\p'], engines, ...hello }));
  await welcome;
}

export const call = (method: string, url: string, payload?: object) => app!.inject({ method: method as 'GET', url: `/api${url}`, headers: auth, ...(payload && { payload }) });
export const job = (id: string) => db.jobs.get(id)!;
export const finish = (jobId: string, status = 'done', extra: object = {}) => runner!.send(JSON.stringify({ type: 'job.finished', jobId, status, ...extra }));
