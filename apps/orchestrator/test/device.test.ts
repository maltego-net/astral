// Токен десктоп-острова (4.8): только ISLAND_ROUTES, остальное — 403; полный токен приложения не затронут.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, DESKTOP_PROTOCOL } from '../src/app.ts';
import { openDb } from '../src/db.ts';

const APP = 'a'.repeat(32);
const DEV = 'd'.repeat(32);
const dev = { authorization: `Bearer ${DEV}` };
let app: FastifyInstance;

beforeEach(async () => {
  app = await buildApp({ db: openDb(':memory:'), appToken: APP, runnerTokens: {}, deviceTokens: { 'desktop-pc': DEV } });
});
afterEach(() => app.close());

describe('DEVICE_TOKENS', () => {
  it('пускает в маршруты острова', async () => {
    for (const url of ['/agents', '/approvals?status=pending', '/settings', '/attachments', '/agents/dev/messages?limit=6']) expect((await app.inject({ url, headers: dev })).statusCode, url).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/ui/ticket', headers: dev })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/agents/nope/messages', headers: dev, payload: { text: 'hi' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/todos/quick', headers: dev, payload: { text: 'Buy bread' } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/approvals/nope/answer', headers: dev, payload: { decision: 'approve' } })).statusCode).toBe(404);
  });

  it('всё остальное — 403 token scope', async () => {
    for (const [method, url] of [['GET', '/tasks'], ['POST', '/tasks'], ['POST', '/control/pause'], ['POST', '/approvals/x/decide'], ['PATCH', '/engines/claude'], ['GET', '/memory'], ['POST', '/memory/x/forget'], ['POST', '/janitor/run'], ['GET', '/calendar/sources'], ['GET', '/calendar/range?from=2026-10-05&to=2026-10-06'], ['POST', '/events'], ['GET', '/vault/tree'], ['GET', '/vault/file?path=Inbox/a.md'], ['GET', '/vault/status']] as const) {
      const r = await app.inject({ method, url, headers: dev, ...(method !== 'GET' && { payload: {} }) });
      expect(r.statusCode, `${method} ${url}`).toBe(403);
      expect(r.json()).toEqual({ error: 'token scope' });
    }
  });

  it('чужой токен — 401, токен приложения — как раньше', async () => {
    expect((await app.inject({ url: '/agents', headers: { authorization: `Bearer ${'x'.repeat(32)}` } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/tasks', headers: { authorization: `Bearer ${APP}` } })).statusCode).toBe(200);
  });

  it('/version отдаёт протокол десктопа', async () => {
    expect((await app.inject('/version')).json()).toMatchObject({ protocol: DESKTOP_PROTOCOL });
  });
});
