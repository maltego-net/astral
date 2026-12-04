// Dura → Life в собранном приложении: поддельный dura.fetch, частый тик. Задача Life появляется одна (тики не
// накладываются, даже если Dura отвечает дольше тика), уходит в очередь и стартует на раннере; повтор — ничего нового.
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@kityz/core';
import { buildApp } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';
import type { DuraNote } from '../src/dura.ts';

const APP = 'a'.repeat(32);
const RUNNER = 'r'.repeat(32);
let app: FastifyInstance | undefined;
let runner: WebSocket | undefined;
afterEach(async () => {
  runner?.close();
  await app?.close();
  app = runner = undefined;
});

const note = (id: string, at: number, body: string): DuraNote => ({ id, title: `Note ${id}`, body, source: 'user', hash: `h-${id}`, updated_at: at });

async function start(fetchImpl: typeof fetch): Promise<{ db: Db; starts: { taskId: string; prompt: string }[] }> {
  const db = openDb(':memory:');
  const starts: { taskId: string; prompt: string }[] = [];
  app = await buildApp({ db, appToken: APP, runnerTokens: { 'home-pc': RUNNER }, webDist: null, reminderTickMs: 0, scheduleTickMs: 50, dura: { url: 'http://dura.test/', token: 'd'.repeat(16), tickMs: 20, fetch: fetchImpl } });
  await app.listen({ host: '127.0.0.1', port: 0 });
  runner = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/runner`, { headers: { authorization: `Bearer ${RUNNER}` } });
  runner.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'job.start') starts.push(m);
  });
  await new Promise((r) => runner!.once('open', r));
  const welcome = new Promise((r) => runner!.once('message', r));
  runner.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'home-pc', name: 'Server', platform: 'linux', roots: ['/srv/p'], engines: ['claude', 'codex'] }));
  await welcome;
  return { db, starts };
}

describe('Dura → Life (приложение)', () => {
  it('записанные заметки → одна задача Life в очереди и на раннере; медленная Dura не даёт дублей; повтор — ничего', async () => {
    let calls = 0;
    const notes = [note('n1', 1_000, 'Call the dentist on Friday'), note('n2', 2_000, 'Idea: a reading list for winter')];
    const slowDura = (async (url: string, init: RequestInit) => {
      calls++;
      expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${'d'.repeat(16)}`);
      await new Promise((r) => setTimeout(r, 120)); // дольше тика (20 мс): следующие тики приходят, пока этот ждёт
      const since = Number(new URL(url).searchParams.get('since'));
      return new Response(JSON.stringify(notes.filter((n) => n.updated_at >= since)));
    }) as typeof fetch;
    const { db, starts } = await start(slowDura);

    await expect.poll(() => db.tasks.list({ assignee: 'life' }).length, { timeout: 5_000 }).toBe(1);
    const [task] = db.tasks.list({ assignee: 'life' });
    expect(task).toMatchObject({ title: 'Triage 2 captured notes', assignee: 'life' });
    expect(task!.details).toMatch(/<note id="n1" source="user"[^>]*>\n# Note n1\nCall the dentist on Friday\n<\/note>/);
    // в очереди и запущена на раннере
    expect(db.jobs.byTask(task!.id).length).toBe(1);
    await expect.poll(() => starts.some((s) => s.taskId === task!.id), { timeout: 5_000 }).toBe(true);

    // ещё несколько тиков: те же заметки уже видели — ни задач, ни запусков
    const before = calls;
    await expect.poll(() => calls, { timeout: 5_000 }).toBeGreaterThan(before + 2);
    expect(db.tasks.list({ assignee: 'life' }).length).toBe(1);
    expect(db.jobs.byTask(task!.id).length).toBe(1);
  });
});
