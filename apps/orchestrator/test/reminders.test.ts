import { afterEach, describe, expect, it } from 'vitest';
import { createECDH, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import webpush from 'web-push';
import { buildApp } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';
import type { PushSender } from '../src/push.ts';

const APP_TOKEN = 'a'.repeat(32);
const auth = { authorization: `Bearer ${APP_TOKEN}` };
const vapidKeys = webpush.generateVAPIDKeys();
const vapid = { ...vapidKeys, subject: 'mailto:test@example.com' };

/** Настоящие ключи подписки браузера: P-256 публичный ключ + 16 байт auth. */
function subscription(endpoint = 'https://push.example.com/send/abc') {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint, expirationTime: null, keys: { p256dh: ecdh.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } };
}

let app: FastifyInstance;
let db: Db;
let sent: { endpoint: string; payload: any }[];
afterEach(() => app?.close());

async function start(opts: { vapid?: typeof vapid | null; sender?: PushSender } = {}) {
  db = openDb(':memory:');
  sent = [];
  const sender: PushSender =
    opts.sender ??
    (async (sub, payload) => {
      sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    });
  app = await buildApp({ db, appToken: APP_TOKEN, runnerTokens: {}, webDist: null, reminderTickMs: 0, vapid: opts.vapid === undefined ? vapid : opts.vapid, pushSender: sender });
}
const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: auth, payload });

describe('напоминания: API', () => {
  it('создание, список, изменение; валидация', async () => {
    await start();
    const r = await post('/api/reminders', { text: 'Выпить таблетку', dueAt: '2026-10-01T09:00:00+02:00', repeat: 'FREQ=DAILY' });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ text: 'Выпить таблетку', dueAt: '2026-10-01T07:00:00.000Z', repeat: 'FREQ=DAILY', status: 'pending' }); // хранится в UTC
    const id = r.json().id;
    expect((await app.inject({ url: '/api/reminders?status=pending', headers: auth })).json()).toHaveLength(1);
    expect((await app.inject({ method: 'PATCH', url: `/api/reminders/${id}`, headers: auth, payload: { status: 'cancelled' } })).json().status).toBe('cancelled');
    expect((await app.inject({ url: '/api/reminders?status=pending', headers: auth })).json()).toHaveLength(0);

    expect((await post('/api/reminders', { text: 'x', dueAt: 'завтра' })).statusCode).toBe(400);
    expect((await post('/api/reminders', { text: 'x', dueAt: '2026-10-01T09:00:00Z', repeat: 'hourly' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/reminders/nope', headers: auth, payload: { status: 'done' } })).statusCode).toBe(404);
    expect((await app.inject('/api/reminders')).statusCode).toBe(401);
  });
});

describe('напоминания: таймер', () => {
  it('одноразовое → sent, сообщение Life и пуш; будущее и отменённое не трогаются', async () => {
    await start();
    await post('/api/push/subscribe', subscription());
    const due = (await post('/api/reminders', { text: 'Позвонить маме', dueAt: '2026-10-01T09:00:00Z' })).json();
    const future = (await post('/api/reminders', { text: 'Потом', dueAt: '2026-10-01T12:00:00Z' })).json();
    const cancelled = (await post('/api/reminders', { text: 'Отменено', dueAt: '2026-10-01T08:00:00Z' })).json();
    await app.inject({ method: 'PATCH', url: `/api/reminders/${cancelled.id}`, headers: auth, payload: { status: 'cancelled' } });

    expect(await app.fireReminders(Date.parse('2026-10-01T09:00:30Z'))).toBe(1);
    expect(db.reminders.get(due.id)?.status).toBe('sent');
    expect(db.reminders.get(future.id)?.status).toBe('pending');
    expect(db.messages.list('life', 10)).toMatchObject([{ author: 'life', text: '⏰ Позвонить маме' }]);
    expect(sent).toEqual([{ endpoint: 'https://push.example.com/send/abc', payload: { title: 'Reminder', body: 'Позвонить маме', url: '/#/reminders', tag: `reminder-${due.id}`, kind: 'reminder', repeat: null, urgent: false } }]);
    expect(await app.fireReminders(Date.parse('2026-10-01T09:01:00Z'))).toBe(0); // второй раз не срабатывает
  });

  it('с повтором → остаётся pending со следующим сроком, пропущенные не копятся', async () => {
    await start();
    const r = (await post('/api/reminders', { text: 'Зарядка', dueAt: '2026-10-01T07:00:00Z', repeat: 'FREQ=DAILY' })).json();
    expect(await app.fireReminders(Date.parse('2026-10-04T10:00:00Z'))).toBe(1); // ПК был выключен три дня — одно напоминание
    expect(db.reminders.get(r.id)).toMatchObject({ status: 'pending', dueAt: '2026-10-05T07:00:00.000Z' });
  });
});

describe('Web Push', () => {
  it('без VAPID-ключей: ключа нет, подписка — 409, пуши не отправляются', async () => {
    await start({ vapid: null });
    expect((await app.inject({ url: '/api/push/key', headers: auth })).json()).toEqual({ publicKey: null });
    expect((await post('/api/push/subscribe', subscription())).statusCode).toBe(409);
    expect((await post('/api/push/test', {})).json()).toEqual({ sent: 0 });
  });

  it('подписка только на https, отписка, тестовый пуш', async () => {
    await start();
    expect((await app.inject({ url: '/api/push/key', headers: auth })).json()).toEqual({ publicKey: vapid.publicKey });
    expect((await post('/api/push/subscribe', subscription('http://127.0.0.1:22/x'))).statusCode).toBe(400);
    expect((await post('/api/push/subscribe', { ...subscription(), extra: 1 })).statusCode).toBe(400);
    await post('/api/push/subscribe', subscription());
    await post('/api/push/subscribe', subscription()); // тот же endpoint — обновление, не дубль
    expect(db.push.list()).toHaveLength(1);
    expect((await post('/api/push/test', {})).json()).toEqual({ sent: 1 });
    await post('/api/push/unsubscribe', { endpoint: 'https://push.example.com/send/abc' });
    expect(db.push.list()).toHaveLength(0);
  });

  it('push-сервис ответил 410 → подписка удалена; другая ошибка — подписка остаётся', async () => {
    const fail = (status: number): PushSender => async () => {
      throw Object.assign(new Error('push failed'), { statusCode: status });
    };
    await start({ sender: fail(410) });
    await post('/api/push/subscribe', subscription());
    expect((await post('/api/push/test', {})).json()).toEqual({ sent: 0 });
    expect(db.push.list()).toHaveLength(0);

    await app.close();
    await start({ sender: fail(500) });
    await post('/api/push/subscribe', subscription());
    await post('/api/push/test', {});
    expect(db.push.list()).toHaveLength(1);
  });

  it('web-push шифрует наш payload под ключи подписки и подписывает VAPID', () => {
    const sub = subscription();
    const req = webpush.generateRequestDetails(sub, JSON.stringify({ title: 'Reminder', body: 'тест' }), { vapidDetails: vapid, TTL: 3600 });
    expect(req.endpoint).toBe(sub.endpoint);
    expect(req.headers).toMatchObject({ 'Content-Encoding': 'aes128gcm', TTL: 3600 });
    expect(String(req.headers.Authorization)).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
    expect((req.body as Buffer).includes(Buffer.from('Напоминание'))).toBe(false); // зашифровано
  });
});
