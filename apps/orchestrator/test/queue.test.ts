// Очередь и планировщик (шаг 3.1): слоты, выбор движка в момент старта, лимиты, пауза, «стоп всем» — на поддельном раннере.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROTOCOL_VERSION } from '@kityz/core';
import { openDb } from '../src/db.ts';
import { createScheduler, dayStart, type EngineSlots } from '../src/dispatcher.ts';
import { Env } from '../src/env.ts';
import { loadAgents } from '../src/personas.ts';
import { app, call, cancels, close, connect, db, finish, job, pushes, runner, start, starts } from './helpers.ts';

afterEach(close);

const newTask = async (payload: object = {}) => (await call('POST', '/tasks', { title: 'Add median()', assignee: 'dev', target: { machineId: 'home-pc', repoPath: 'D:\\p\\sandbox' }, ...payload })).json() as { id: string };
const run = async (taskId: string, body?: object) => {
  const r = await call('POST', `/tasks/${taskId}/run`, body ?? {});
  expect(r.statusCode, r.body).toBe(202);
  return r.json() as { id: string; status: string };
};

describe('очередь', () => {
  it('две задачи Dev: вторая ждёт Claude (engine_busy) и стартует сама, когда первая закончилась; /queue с позицией', async () => {
    await start({ engineSlots: { claude: { main: 1, fast: 1 }, codex: { main: 0, fast: 0 } } });
    await connect();
    const a = await run((await newTask({ title: 'A' })).id);
    const b = await run((await newTask({ title: 'B' })).id);
    expect(job(a.id)).toMatchObject({ status: 'running', engine: 'claude', machineId: 'home-pc' });
    expect(job(b.id)).toMatchObject({ status: 'queued', engine: null, wait: { code: 'engine_busy', text: 'waiting for Claude / Codex: slot busy' } });
    expect((await call('GET', '/queue')).json()).toMatchObject([{ job: { id: b.id }, task: { title: 'B' }, agent: 'dev', position: 1 }]);
    expect((await call('GET', '/engines')).json()).toMatchObject([{ engine: 'claude', state: 'ok', slots: { main: { used: 1, total: 1 } } }, { engine: 'codex' }]);
    expect((await call('GET', '/agents')).json().find((x: any) => x.id === 'dev')).toMatchObject({ wait: { code: 'engine_busy' } });
    finish(a.id);
    await expect.poll(() => job(b.id).status).toBe('running');
    expect(starts.map((s) => s.jobId)).toEqual([a.id, b.id]);
  });

  it('приоритет: urgent раньше normal, при равном — по времени; отмена запуска в очереди без раннера', async () => {
    await start({ engineSlots: { claude: { main: 1, fast: 1 } } });
    await connect();
    const busy = await run((await newTask({ title: 'busy' })).id);
    const normal = await run((await newTask({ title: 'normal' })).id);
    const low = await run((await newTask({ title: 'low', priority: 'low' })).id);
    const urgent = await run((await newTask({ title: 'urgent', priority: 'urgent' })).id);
    const later = await run((await newTask({ title: 'normal 2' })).id);
    expect((await call('GET', '/queue')).json().map((q: any) => q.task.title)).toEqual(['urgent', 'normal', 'normal 2', 'low']);
    expect((await call('POST', `/jobs/${later.id}/cancel`)).statusCode).toBe(202);
    expect(job(later.id)).toMatchObject({ status: 'cancelled', finishedAt: expect.any(String) });
    expect(cancels).toEqual([]); // раннер о нём и не знал
    finish(busy.id);
    await expect.poll(() => job(urgent.id).status).toBe('running');
    finish(urgent.id);
    await expect.poll(() => job(normal.id).status).toBe('running');
    expect(job(low.id).status).toBe('queued');
  });

  it('запуски в очереди переживают перезапуск оркестратора', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-q-')), 'kityz.db');
    await start({}, file);
    const queued = await run((await newTask()).id); // машины нет
    expect(job(queued.id).wait).toMatchObject({ code: 'machine_offline', text: 'machine home-pc is offline' });
    await app!.close();
    db.close();
    await start({}, file);
    expect(job(queued.id).status).toBe('queued');
    await connect();
    await expect.poll(() => job(queued.id).status).toBe('running');
    expect(starts[0].jobId).toBe(queued.id);
  });

  it('чат Life идёт в полосе fast, пока Dev занимает main', async () => {
    await start({ engineSlots: { claude: { main: 1, fast: 1 }, codex: { main: 0, fast: 0 } } });
    await connect();
    const kevin = await run((await newTask()).id);
    const chat = (await call('POST', '/agents/life/messages', { text: 'Привет' })).json();
    await expect.poll(() => job(chat.jobId).status).toBe('running');
    expect(job(chat.jobId)).toMatchObject({ lane: 'fast', engine: 'claude' });
    expect(job(kevin.id)).toMatchObject({ lane: 'main', status: 'running' });
  });
});

describe('выбор движка', () => {
  it('ручной движок запуска; preferred; fallback, когда preferred exhausted (PATCH /engines)', async () => {
    await start({ engineSlots: { claude: { main: 5, fast: 1 }, codex: { main: 5, fast: 1 } } });
    await connect();
    expect(job((await run((await newTask()).id, { engine: 'codex' })).id).engine).toBe('codex');
    expect(job((await run((await newTask()).id)).id).engine).toBe('claude');
    const r = await call('PATCH', '/engines/claude', { state: 'exhausted', resetAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(r.json()).toMatchObject({ engine: 'claude', state: 'exhausted', source: 'manual' });
    expect(job((await run((await newTask()).id)).id).engine).toBe('codex');
    // ручной выбор недоступного движка — ждём именно его
    const pinned = await run((await newTask()).id, { engine: 'claude' });
    expect(job(pinned.id)).toMatchObject({ status: 'queued', wait: { code: 'engine_exhausted', text: expect.stringMatching(/^asleep: Claude until \d\d:\d\d$/) } });
  });

  it('оба exhausted → ждём с причиной и ровно один пуш; после reset_at движок снова ok и запуск стартует', async () => {
    await start();
    await connect();
    await call('PATCH', '/engines/codex', { state: 'exhausted', resetAt: new Date(Date.now() + 3_600_000).toISOString() });
    const first = await run((await newTask()).id);
    finish(first.id, 'limit', { resetAt: new Date(Date.now() + 400).toISOString() });
    await expect.poll(() => pushes.filter((p) => p.title === 'Both engines hit their limits')).toHaveLength(1);
    expect(pushes.find((p) => p.title === 'Both engines hit their limits')!.body).toMatch(/^Claude until \d\d:\d\d, Codex until \d\d:\d\d\. Tasks in the queue: 1$/);
    const cont = db.jobs.byTask(first.id ? db.jobs.get(first.id)!.taskId : '').at(-1)!;
    expect(cont).toMatchObject({ kind: 'continuation', status: 'queued', wait: { code: 'engine_exhausted' } });
    await new Promise((r) => setTimeout(r, 150));
    expect(pushes.filter((p) => p.title === 'Both engines hit their limits')).toHaveLength(1); // не спамим
    await expect.poll(() => job(cont.id).status, { timeout: 2_000 }).toBe('running'); // claude сбросился
    expect(job(cont.id).engine).toBe('claude');
    expect((await call('GET', '/engines')).json()[0]).toMatchObject({ engine: 'claude', state: 'ok', resetAt: null });
  });

  it('лимит без времени сброса → exhausted на cooldown', async () => {
    await start({ limitCooldownMs: 3_600_000 });
    await connect();
    const first = await run((await newTask()).id);
    finish(first.id, 'limit', { error: 'usage limit' });
    await expect.poll(() => db.engines.list()[0]?.state).toBe('exhausted');
    const resetIn = Date.parse(db.engines.list()[0]!.resetAt!) - Date.now();
    expect(resetIn).toBeGreaterThan(3_500_000);
    expect(resetIn).toBeLessThanOrEqual(3_600_000);
  });

  it('limit_warning от CLI → движок low, но запуски на нём идут', async () => {
    await start({ engineSlots: { claude: { main: 5, fast: 1 }, codex: { main: 5, fast: 1 } } });
    await connect();
    const a = await run((await newTask()).id);
    runner!.send(JSON.stringify({ type: 'job.event', jobId: a.id, seq: 0, at: new Date().toISOString(), event: { type: 'limit_warning', resetAt: new Date(Date.now() + 3_600_000).toISOString() } }));
    await expect.poll(() => db.engines.list()[0]?.state).toBe('low');
    expect(job((await run((await newTask()).id)).id).engine).toBe('claude');
  });
});

describe('машины, дневной лимит, пауза', () => {
  it('машина офлайн → machine_offline; подключилась → запуск стартовал', async () => {
    await start();
    const j = await run((await newTask()).id);
    expect(j.status).toBe('queued');
    expect(job(j.id).wait!.code).toBe('machine_offline');
    await connect();
    await expect.poll(() => job(j.id).status).toBe('running');
  });

  it('дневной лимит запусков на агента: сверх лимита — daily_cap и один пуш', async () => {
    await start({ dailyJobCap: 2, engineSlots: { claude: { main: 5, fast: 1 }, codex: { main: 5, fast: 1 } } });
    await connect();
    for (let i = 0; i < 2; i++) await run((await newTask({ title: `t${i}` })).id);
    const third = await run((await newTask({ title: 't3' })).id);
    const fourth = await run((await newTask({ title: 't4' })).id);
    expect(job(third.id)).toMatchObject({ status: 'queued', wait: { code: 'daily_cap', text: 'daily limit of 2 runs, until midnight' } });
    expect(job(fourth.id).wait!.code).toBe('daily_cap');
    expect(pushes.filter((p) => p.title === 'Dev: daily run limit')).toHaveLength(1);
    // чат (полоса fast) лимитом не считается
    const chat = (await call('POST', '/agents/dev/messages', { text: 'как дела?' })).json();
    await expect.poll(() => job(chat.jobId).status).toBe('running');
  });

  it('«стоп всем»: бегущие отменены через раннер, очередь на паузе (переживает перезапуск); resume — снова стартуем', async () => {
    await start({ engineSlots: { claude: { main: 1, fast: 1 }, codex: { main: 0, fast: 0 } } });
    await connect();
    const a = await run((await newTask({ title: 'A' })).id);
    const b = await run((await newTask({ title: 'B' })).id);
    const r = await call('POST', '/control/stop-all');
    expect(r.json()).toEqual({ cancelled: 1, paused: true });
    await expect.poll(() => cancels).toEqual([a.id]);
    expect(pushes.at(-1)).toMatchObject({ title: 'All agents stopped' });
    finish(a.id, 'cancelled');
    await expect.poll(() => job(b.id).wait?.code).toBe('paused');
    expect(job(b.id).status).toBe('queued');
    expect((await call('GET', '/control')).json()).toEqual({ paused: true });
    expect(db.settings.get('paused')).toBe('1');
    await call('POST', '/control/resume');
    await expect.poll(() => job(b.id).status).toBe('running');
  });

  it('пауза не трогает бегущий запуск', async () => {
    await start();
    await connect();
    const a = await run((await newTask()).id);
    await call('POST', '/control/pause');
    expect(job(a.id).status).toBe('running');
    expect(cancels).toEqual([]);
    const b = await run((await newTask({ title: 'B' })).id);
    expect(job(b.id).wait!.code).toBe('paused');
  });
});

describe('планировщик напрямую', () => {
  it('сбой отправки job.start → запуск вернулся в очередь, слот свободен', () => {
    const d = openDb(':memory:');
    const agents = loadAgents(fileURLToPath(new URL('../../../', import.meta.url)));
    d.machines.online({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'home-pc', name: 'PC', platform: 'win32', roots: ['D:\\p'], engines: ['claude'] } as any);
    const task = d.tasks.create({ title: 'T', assignee: 'dev' });
    const id = d.jobs.create({ taskId: task.id });
    let ok = false;
    const launched: string[] = [];
    const s = createScheduler({ db: d, agents, isOnline: () => true, launch: (j) => (launched.push(j.id), ok), notify: () => {}, broadcast: () => {}, onWait: () => {} });
    s.schedule();
    expect(launched).toEqual([id]);
    expect(d.jobs.get(id)).toMatchObject({ status: 'queued', engine: null, startedAt: null, wait: { code: 'machine_offline' } });
    expect(s.engines()[0]!.slots.main.used).toBe(0);
    ok = true;
    s.schedule();
    expect(d.jobs.get(id)).toMatchObject({ status: 'running', engine: 'claude', wait: null });
  });

  it('dayStart: полночь в часовом поясе владельца', () => {
    const at = Date.parse('2026-10-01T21:30:00Z'); // 23:30 в Берлине (CEST)
    expect(new Date(dayStart('Europe/Berlin', at)).toISOString()).toBe('2026-09-30T22:00:00.000Z');
    expect(new Date(dayStart('UTC', at)).toISOString()).toBe('2026-10-01T00:00:00.000Z');
  });
});

describe('полоса сессий', () => {
  const agents = loadAgents(fileURLToPath(new URL('../../../', import.meta.url)));
  function server(o: { platform?: string; slots?: EngineSlots } = {}) {
    const d = openDb(':memory:');
    d.machines.online({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'server', name: 'Server', platform: o.platform ?? 'linux', roots: ['/srv'], engines: ['claude', 'codex'] } as any);
    const launched: string[] = [];
    const s = createScheduler({ db: d, agents, isOnline: () => true, launch: (j) => (launched.push(j.id), true), notify: () => {}, broadcast: () => {}, onWait: () => {}, slots: o.slots });
    const session = (repoPath = '', engine = 'claude') => d.sessions.create({ title: 'Fix login', engine, model: 'sonnet', effort: 'high', machineId: repoPath ? 'server' : null, repoPath });
    const enqueue = (taskId: string) => d.jobs.create({ taskId, lane: 'session' });
    return { d, s, launched, session, enqueue };
  }

  it('ENGINE_SLOTS без ключа session разбирается, у полосы 2 места', () => {
    const slots = Env.shape.ENGINE_SLOTS.parse('{"claude":{"main":1,"fast":1},"codex":{"main":1,"fast":1}}');
    expect(server({ slots }).s.engines()[0]!.slots.session).toEqual({ used: 0, total: 2 });
  });

  it('две сессии на одну папку: вторая ждёт folder_busy, пока первая не закончится; в очереди — название сессии', () => {
    const { d, s, launched, session, enqueue } = server();
    const a = enqueue(session('/srv/app').taskId);
    const second = session('/srv/app');
    const b = enqueue(second.taskId);
    s.schedule();
    expect(launched).toEqual([a]);
    expect(d.jobs.get(b)).toMatchObject({ status: 'queued', wait: { code: 'folder_busy' } });
    d.sessions.update(second.id, { title: 'Renamed' });
    expect(s.queue()[0]!.task.title).toBe('Renamed');
    d.jobs.finish({ type: 'job.finished', jobId: a, status: 'done' });
    s.schedule();
    expect(d.jobs.get(b)).toMatchObject({ status: 'running', engine: 'claude', wait: null });
  });

  it('оба места session у Claude заняты: третья сессия ждёт engine_busy, а чат агента в полосе fast стартует', () => {
    const { d, s, launched, session, enqueue } = server();
    const [a, b, c] = ['/srv/a', '/srv/b', '/srv/c'].map((p) => enqueue(session(p).taskId));
    const chat = d.jobs.create({ taskId: d.tasks.create({ title: 'Chat', assignee: 'life' }).id, lane: 'fast' });
    s.schedule();
    expect(launched).toEqual([a, b, chat]);
    expect(d.jobs.get(c!)).toMatchObject({ status: 'queued', wait: { code: 'engine_busy' } });
    expect(d.jobs.get(chat)).toMatchObject({ status: 'running', lane: 'fast' });
    expect(s.engines()[0]!.slots.session).toEqual({ used: 2, total: 2 });
  });

  it('запуск сессии не отменяется за отсутствие персоны; движок — из строки сессии, в том числе у answer', () => {
    const { d, s, session, enqueue } = server();
    const row = session('', 'codex');
    const first = enqueue(row.taskId);
    s.schedule();
    expect(d.jobs.get(first)).toMatchObject({ status: 'running', engine: 'codex', machineId: 'server' });
    d.jobs.finish({ type: 'job.finished', jobId: first, status: 'done' });
    d.sessions.update(row.id, { engine: 'claude' });
    const answer = d.jobs.create({ taskId: row.taskId, lane: 'session', kind: 'answer', prevJobId: first });
    s.schedule();
    expect(d.jobs.get(answer)).toMatchObject({ status: 'running', engine: 'claude' });
  });

  it('онлайн только раннер на Windows: запуск сессии ждёт machine_offline и не уходит на ПК', () => {
    const { d, s, launched, session, enqueue } = server({ platform: 'win32' });
    const j = enqueue(session().taskId);
    s.schedule();
    expect(launched).toEqual([]);
    expect(d.jobs.get(j)).toMatchObject({ status: 'queued', wait: { code: 'machine_offline' } });
  });
});
