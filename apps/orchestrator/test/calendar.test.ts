// Календарь (5.3): шифрование, утечка ссылки (API, /ui, логи, last_error, пуш), ETag, битый фид, мои события, напоминания, список.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { toInstant } from '@kityz/core';
import { buildApp } from '../src/app.ts';
import { calendarService } from '../src/calendar.ts';
import { openDb, type Db } from '../src/db.ts';
import type { IcsResult } from '../src/icsfetch.ts';
import { decrypt, encrypt, secretsKey } from '../src/secrets.ts';

const TZ = 'Europe/Berlin';
const NOW = toInstant({ date: '2026-10-05', time: '10:00' }, TZ);
const MARK = 'LEAKMARK7f3a';
const URL_UNI = `https://calendar.example.com/ical/${MARK}/basic.ics`;
const KEY = randomBytes(32);
const APP_TOKEN = 'a'.repeat(32);
const auth = { authorization: `Bearer ${APP_TOKEN}` };
const ics = (f: string) => fs.readFileSync(new URL(`./fixtures/ics/${f}`, import.meta.url), 'utf8');

describe('секреты', () => {
  it('round-trip; без ключа — понятная ошибка; другой ключ — «re-add the calendar»', () => {
    const enc = encrypt(KEY, URL_UNI);
    expect(enc).not.toContain(MARK);
    expect(decrypt(KEY, enc)).toBe(URL_UNI);
    expect(() => encrypt(null, URL_UNI)).toThrow(/SECRETS_KEY/);
    expect(() => decrypt(randomBytes(32), enc)).toThrow(/re-add the calendar/);
    expect(() => secretsKey('c2hvcnQ=')).toThrow(/32 bytes/);
  });
});

let app: FastifyInstance;
let db: Db;
afterEach(() => app?.close());

describe('API календаря', () => {
  let logs: string[];
  let pushes: string[];
  let fetches: { url: string; etag: string | null }[];
  let answer: (url: string, etag: string | null) => IcsResult | Error;

  async function start(key: Buffer | null = KEY) {
    db = openDb(':memory:');
    logs = [];
    pushes = [];
    fetches = [];
    answer = (url) => ({ status: 200, body: ics(url.includes('google') ? 'google.ics' : 'uni.ics'), etag: '"v1"', lastModified: null });
    app = await buildApp({
      db, appToken: APP_TOKEN, runnerTokens: {}, webDist: null, reminderTickMs: 0, secretsKey: key,
      calendar: {
        tickMs: 0, now: () => NOW,
        fetch: async (url, cond) => {
          fetches.push({ url, etag: cond.etag });
          const a = answer(url, cond.etag);
          if (a instanceof Error) throw a;
          return a;
        },
      },
      vapid: { publicKey: 'k', privateKey: 'k', subject: 'mailto:t@example.com' },
      pushSender: async (_s, p) => void pushes.push(p),
      logger: { level: 'trace', stream: { write: (s: string) => void logs.push(s) } },
    });
    db.push.save({ endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } });
    await app.listen({ host: '127.0.0.1', port: 0 });
  }
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => app.inject({ method, url: `/api${url}`, headers: auth, ...(payload && { payload }) });

  it('без SECRETS_KEY подписка не создаётся', async () => {
    await start(null);
    const r = await call('POST', '/calendar/sources', { name: 'KLU', url: URL_UNI, kind: 'uni' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/SECRETS_KEY/);
  });

  it('ссылка не уходит никуда: API, /ui, логи, last_error, пуш; ETag → 304; три ошибки — один пуш', async () => {
    await start();
    const { ticket } = (await call('POST', '/ui/ticket')).json();
    const frames: string[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ui?ticket=${ticket}`);
    ws.on('message', (d) => frames.push(d.toString()));
    await new Promise((r) => ws.once('open', r));

    const bodies: string[] = [];
    const add = await call('POST', '/calendar/sources', { name: 'KLU', url: URL_UNI.replace('https://', 'webcal://'), kind: 'uni' });
    expect(add.statusCode).toBe(201);
    expect(add.json()).toMatchObject({ name: 'KLU', urlHint: 'calendar.example.com/…7f3a', agentVisibility: 'full', events: 4, rangeFrom: '2026-10-01', lastError: null });
    expect(fetches[0]).toEqual({ url: URL_UNI, etag: null }); // webcal → https, расшифровка работает
    const id = add.json().id as string;
    bodies.push(add.body);

    answer = (_u, etag) => (etag === '"v1"' ? { status: 304 } : new Error('unexpected'));
    const again = await call('POST', `/calendar/sources/${id}/refresh`);
    expect(again.json()).toMatchObject({ events: 4, lastError: null });
    expect(fetches[1]!.etag).toBe('"v1"');
    bodies.push(again.body, (await call('GET', '/calendar/sources')).body, (await call('PATCH', `/calendar/sources/${id}`, { name: 'Uni' })).body);
    bodies.push((await call('GET', '/calendar/range?from=2026-10-01&to=2026-10-31')).body);

    // сервер падает с текстом, в котором есть ссылка, — три раза подряд
    answer = (url) => new Error(`ECONNRESET while fetching ${url}`);
    for (let i = 0; i < 3; i++) bodies.push((await call('POST', `/calendar/sources/${id}/refresh`)).body);
    const src = db.cal.source(id)!;
    expect(src).toMatchObject({ errorCount: 3, lastError: 'ECONNRESET while fetching [link]' });
    expect(db.cal.stats(id).events).toBe(4); // старые вхождения не стёрты
    expect(pushes).toHaveLength(1);
    expect(JSON.parse(pushes[0]!)).toMatchObject({ title: 'Calendar', body: 'Uni: ECONNRESET while fetching [link]' });
    expect(Date.parse(src.nextFetchAt!) - NOW).toBe(60 * 60_000); // backoff: 15 → 30 → 60 мин

    await expect.poll(() => frames.some((f) => f.includes('calendar.source.updated'))).toBe(true);
    ws.close();
    const everything = [...bodies, ...frames, ...logs, ...pushes, src.lastError ?? '', src.urlEnc].join('\n');
    expect(everything).not.toContain(MARK);
  });

  it('битый файл — ошибка в статусе, вхождения прежние; диапазон больше 62 дней — 400', async () => {
    await start();
    const id = (await call('POST', '/calendar/sources', { name: 'KLU', url: URL_UNI, kind: 'uni' })).json().id;
    answer = () => ({ status: 200, body: ics('broken.ics'), etag: '"v2"', lastModified: null });
    expect((await call('POST', `/calendar/sources/${id}/refresh`)).statusCode).toBe(400);
    expect(db.cal.source(id)!.lastError).toMatch(/broken/);
    expect(db.cal.stats(id).events).toBe(4);
    expect((await call('GET', '/calendar/range?from=2026-10-01&to=2026-12-31')).statusCode).toBe(400);
  });

  it('Event одной строкой: пересечение с парой — чип; напоминание за 30 минут; todo со временем — в списке', async () => {
    await start();
    await call('POST', '/calendar/sources', { name: 'KLU', url: URL_UNI, kind: 'uni' });
    const preview = (await call('POST', '/events/parse', { text: 'Zahnarzt Do 10:30-11:15' })).json();
    expect(preview.overlaps).toEqual([{ title: 'Mathematik', start: '10:00', end: '11:30' }]);
    const ev = (await call('POST', '/events/quick', { text: 'Zahnarzt Do 10:30-11:15 напомни за 30 минут' })).json();
    expect(ev).toMatchObject({ title: 'Zahnarzt', startDate: '2026-10-08', startTime: '10:30', endTime: '11:15', createdBy: 'me' });
    expect(ev.reminders).toEqual([expect.objectContaining({ offsetMin: 30, dueAt: new Date(toInstant({ date: '2026-10-08', time: '10:00' }, TZ)).toISOString(), status: 'pending' })]);
    const todoPreview = (await call('POST', '/todos/parse', { text: 'call bank 2026-10-08 11:00' })).json();
    expect(todoPreview.overlaps.map((o: { title: string }) => o.title).sort()).toEqual(['Mathematik', 'Zahnarzt']);

    const r = (await call('GET', '/calendar/range?from=2026-10-08&to=2026-10-08')).json();
    const zahn = r.items.find((i: { title: string }) => i.title === 'Zahnarzt');
    expect(zahn).toMatchObject({ sourceKind: 'mine', busy: true, overlaps: ['Mathematik'] });
    expect(r.sources.map((s: { id: string }) => s.id)).toEqual(expect.arrayContaining(['mine', 'todo']));
  });
});

describe('мои события (сервис)', () => {
  function svc(start = NOW) {
    const db = openDb(':memory:');
    let clock = start;
    const s = calendarService({ db, key: KEY, tz: () => TZ, reminderTime: () => '09:00', broadcast: () => {}, notify: () => {}, now: () => clock });
    return { db, s, set: (ms: number) => (clock = ms) };
  }

  it('еженедельное 10:00 остаётся 10:00 местного после 25.10.2026; skip убирает вхождение', () => {
    const { s } = svc();
    const e = s.createEvent({ title: 'Seminar', start: { date: '2026-10-22', time: '10:00' }, repeat: 'FREQ=WEEKLY' });
    expect(e).toMatchObject({ endDate: '2026-10-22', endTime: '11:00' }); // длительность по умолчанию
    const starts = () => s.range('2026-10-20', '2026-11-08').items.filter((i) => i.eventId === e.id).map((i) => i.start);
    expect(starts()).toEqual(['2026-10-22T08:00:00.000Z', '2026-10-29T09:00:00.000Z', '2026-11-05T09:00:00.000Z']);
    s.skip(e.id, '2026-10-29');
    expect(starts()).toEqual(['2026-10-22T08:00:00.000Z', '2026-11-05T09:00:00.000Z']);
  });

  it('напоминание повторяющегося события переходит на следующее вхождение; у «весь день» — от времени напоминаний', () => {
    const { s, db, set } = svc();
    const e = s.createEvent({ title: 'Gym', start: { date: '2026-10-05', time: '19:00' }, repeat: 'FREQ=WEEKLY', reminders: [15] });
    const rem = () => db.reminders.ofEvent(e.id)[0]!;
    expect(rem().dueAt).toBe(new Date(toInstant({ date: '2026-10-05', time: '18:45' }, TZ)).toISOString());
    db.reminders.patch(rem().id, { status: 'sent' }); // сработало
    set(toInstant({ date: '2026-10-05', time: '18:46' }, TZ));
    void s.tick();
    expect(rem()).toMatchObject({ status: 'pending', dueAt: new Date(toInstant({ date: '2026-10-12', time: '18:45' }, TZ)).toISOString() });

    const trip = s.createEvent({ title: 'Trip', start: { date: '2026-11-12', time: null }, end: { date: '2026-11-15', time: null }, reminders: [1440] });
    expect(db.reminders.ofEvent(trip.id)[0]!.dueAt).toBe(new Date(toInstant({ date: '2026-11-11', time: '09:00' }, TZ)).toISOString());
    expect(s.range('2026-11-14', '2026-11-14').items.map((i) => [i.title, i.allDay, i.startDate, i.endDate])).toEqual([['Trip', true, '2026-11-12', '2026-11-15']]);
  });

  it('перенос старта сохраняет длительность; конец раньше начала — ошибка', () => {
    const { s } = svc();
    const e = s.createEvent({ title: 'Call', start: { date: '2026-10-06', time: '14:00' }, end: { date: '2026-10-06', time: '15:30' } });
    expect(s.patchEvent(e.id, { start: { date: '2026-10-07', time: '23:00' } })).toMatchObject({ startDate: '2026-10-07', endDate: '2026-10-08', endTime: '00:30' });
    expect(() => s.createEvent({ title: 'x', start: { date: '2026-10-06', time: '14:00' }, end: { date: '2026-10-06', time: '13:00' } })).toThrow(/ends before/);
  });

  it('подписка с напоминанием «за 15 минут до каждой пары» — по одному на вхождение, без дублей', async () => {
    const { s, db, set } = svc(toInstant({ date: '2026-10-07', time: '12:00' }, TZ));
    const src = db.cal.createSource({ name: 'KLU', kind: 'uni', urlEnc: encrypt(KEY, URL_UNI), urlHint: 'x', agentVisibility: 'full', defaultReminderMin: 15 });
    db.cal.replaceOccurrences(src.id, (await import('../src/ics.ts')).expandIcs(ics('uni.ics'), { from: '2026-09-07', to: '2027-04-05' }, TZ).items);
    db.cal.updateSource(src.id, { nextFetchAt: new Date(Date.now() + 86_400_000 * 365 * 5).toISOString() });
    await s.tick();
    await s.tick();
    const occ = db.reminders.list('pending').filter((r) => r.eventId?.startsWith('occ:'));
    expect(occ.map((r) => [r.text, r.dueAt])).toEqual([['Mathematik', new Date(toInstant({ date: '2026-10-08', time: '09:45' }, TZ)).toISOString()]]);
    set(toInstant({ date: '2026-10-08', time: '12:00' }, TZ));
  });
});
