import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';

const APP_TOKEN = 'a'.repeat(32);
const auth = { authorization: `Bearer ${APP_TOKEN}` };
let app: FastifyInstance;

beforeEach(async () => {
  app = await buildApp({ db: openDb(':memory:'), appToken: APP_TOKEN, runnerTokens: {} });
});
afterEach(() => app.close());

const post = (payload: object) => app.inject({ method: 'POST', url: '/tasks', headers: auth, payload });

describe('REST', () => {
  it('/health открыт, остальное — только с токеном', async () => {
    const h = await app.inject('/health');
    expect(h.statusCode).toBe(200);
    expect(h.json()).toMatchObject({ ok: true, db: 'ok' });

    expect((await app.inject('/tasks')).statusCode).toBe(401);
    expect((await app.inject({ url: '/tasks', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
    expect((await app.inject('/machines')).statusCode).toBe(401);
    expect((await app.inject({ url: '/tasks', headers: auth })).statusCode).toBe(200);
  });

  it('создаёт задачу и фильтрует по исполнителю и статусу', async () => {
    const r = await post({ title: 'Купить корм', assignee: 'me' });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ title: 'Купить корм', assignee: 'me', status: 'backlog', priority: 'normal', target: null });
    await post({ title: 'Тест для sum()', assignee: 'dev', target: { machineId: 'home-pc', repoPath: 'C:\\work\\crew-sandbox' } });

    const mine = await app.inject({ url: '/tasks?assignee=me', headers: auth });
    expect(mine.json()).toHaveLength(1);
    const dev = (await app.inject({ url: '/tasks?assignee=dev&status=backlog', headers: auth })).json();
    expect(dev).toHaveLength(1);
    expect(dev[0].target).toEqual({ machineId: 'home-pc', repoPath: 'C:\\work\\crew-sandbox' });
    expect((await app.inject({ url: '/tasks?status=done', headers: auth })).json()).toHaveLength(0);
  });

  it('/system/agent-note: строка от агента в его тред; неизвестный агент — 400; без токена — 401', async () => {
    const r = await app.inject({ method: 'POST', url: '/system/agent-note', headers: auth, payload: { agent: 'lead', text: '⭐ +12 (148), views 1.9k' } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ thread: 'lead', author: 'lead', text: '⭐ +12 (148), views 1.9k' });
    expect((await app.inject({ method: 'POST', url: '/system/agent-note', headers: auth, payload: { agent: 'nobody', text: 'x' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/system/agent-note', payload: { agent: 'lead', text: 'x' } })).statusCode).toBe(401);
  });

  it('GET и PATCH по id', async () => {
    const { id, updatedAt } = (await post({ title: 'Задача', assignee: 'dev' })).json();
    expect((await app.inject({ url: `/tasks/${id}`, headers: auth })).json().id).toBe(id);

    const p = await app.inject({ method: 'PATCH', url: `/tasks/${id}`, headers: auth, payload: { status: 'in_progress', priority: 'high', dueAt: '2026-10-01T09:00:00+02:00' } });
    expect(p.statusCode).toBe(200);
    expect(p.json()).toMatchObject({ status: 'in_progress', priority: 'high', dueAt: '2026-10-01T09:00:00+02:00' });
    expect(p.json().updatedAt >= updatedAt).toBe(true);

    expect((await app.inject({ url: '/tasks/missing', headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: '/tasks/missing', headers: auth, payload: { status: 'done' } })).statusCode).toBe(404);
  });

  it('запуск задачи: 400 исполнителю me, машина офлайн → в очереди с причиной, 404 для неизвестного запуска', async () => {
    const noTarget = (await post({ title: 'x', assignee: 'me' })).json();
    expect((await app.inject({ method: 'POST', url: `/tasks/${noTarget.id}/run`, headers: auth })).statusCode).toBe(400);

    const t = (await post({ title: 'x', assignee: 'dev', target: { machineId: 'home-pc', repoPath: 'C:\\work\\crew-sandbox' } })).json();
    const r = await app.inject({ method: 'POST', url: `/tasks/${t.id}/run`, headers: auth });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ status: 'queued', wait: { code: 'machine_offline', text: 'machine home-pc is offline' } });

    expect((await app.inject({ method: 'POST', url: '/tasks/missing/run', headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ url: '/jobs/missing', headers: auth })).statusCode).toBe(404);
  });

  it('валидация: 400 на плохие данные', async () => {
    expect((await post({ title: 'x', assignee: 'boss' })).statusCode).toBe(400);
    expect((await post({ title: '', assignee: 'me' })).statusCode).toBe(400);
    expect((await post({ title: 'x', assignee: 'me', admin: true })).statusCode).toBe(400);
    expect((await post({ title: 'x', assignee: 'me', parentId: 'nope' })).statusCode).toBe(400);
    expect((await app.inject({ url: '/tasks?assignee=boss', headers: auth })).statusCode).toBe(400);

    const { id } = (await post({ title: 'x', assignee: 'me' })).json();
    const patch = (payload: object) => app.inject({ method: 'PATCH', url: `/tasks/${id}`, headers: auth, payload });
    expect((await patch({})).statusCode).toBe(400);
    expect((await patch({ status: 'flying' })).statusCode).toBe(400);
    expect((await patch({ id: 'other' })).statusCode).toBe(400);
  });
});
