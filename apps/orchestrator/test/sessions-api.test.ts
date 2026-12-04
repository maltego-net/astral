// API сессий и групп (U6): рассылка дельт, группы, папка из корней сервера, поиск, удаление.
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { sessionRoutes } from '../src/sessions.ts';

const open: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

async function setup() {
  const db = openDb(':memory:');
  const sent: { type: string; data: unknown }[] = [];
  const app = Fastify();
  open.push(app);
  const stopped: string[] = [];
  sessionRoutes(app, { db, broadcast: (type, data) => sent.push({ type, data }), enqueue: () => ({ code: 500, error: 'not used here' }), stop: (taskId) => stopped.push(taskId), bind: (id, taskId) => db.attachments.bind(id, taskId, db.attachments.get(id)!.name)! });
  await app.ready();
  const mk = (title = 'S', groupId: string | null = null) => db.sessions.create({ title, groupId, engine: 'claude', model: 'sonnet', effort: 'medium' });
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, ...(payload ? { payload } : {}) });
  const machine = (id: string, platform: string, roots: string[]) => db.machines.online({ machineId: id, name: id, platform, roots, engines: ['claude'] } as never);
  return { db, sent, stopped, mk, call, machine };
}

describe('sessions api', () => {
  it('файлы чата: черновик сессии привязывается к скрытой задаче и попадает в текст; чужой черновик — 409', async () => {
    const db = openDb(':memory:');
    const app = Fastify();
    open.push(app);
    sessionRoutes(app, { db, broadcast: () => {}, enqueue: () => ({ job: {} as never }), stop: () => {}, bind: (id, taskId) => db.attachments.bind(id, taskId, db.attachments.get(id)!.name)! });
    await app.ready();
    const file = (agentId: string, name: string) => db.attachments.add({ sha256: name, gitBlob: name, size: 3, mime: 'text/plain', name, origName: name, agentId, metaStripped: false });
    const s = db.sessions.create({ title: 'S', groupId: null, engine: 'claude', model: 'sonnet', effort: 'medium' });
    const url = `/sessions/${s.id}/messages`;
    const r = await app.inject({ method: 'POST', url, payload: { text: 'Read this', files: [file('session', 'notes.txt').id] } });
    expect(r.statusCode).toBe(202);
    expect(r.json().message.text).toBe('Read this\n\nFiles: notes.txt');
    expect(db.attachments.forTask(s.taskId).map((a) => a.name)).toEqual(['notes.txt']);
    expect((await app.inject({ method: 'POST', url, payload: { text: 'Again', files: [file('dev', 'x.txt').id] } })).statusCode).toBe(409);
  });
  it('без токена приложения маршруты закрыты', async () => {
    const app = await buildApp({ db: openDb(':memory:'), appToken: 'a'.repeat(32), runnerTokens: {} });
    open.push(app);
    expect((await app.inject('/sessions')).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/groups', payload: { name: 'x' } })).statusCode).toBe(401);
  });

  it('переименование и перемещение рассылают session.updated', async () => {
    const { db, sent, mk, call } = await setup();
    const g = db.sessionGroups.create('Работа');
    const s = mk('Старое');
    expect((await call('PATCH', `/sessions/${s.id}`, { title: 'Новое' })).json()).toMatchObject({ title: 'Новое' });
    expect((await call('PATCH', `/sessions/${s.id}`, { groupId: g.id })).json()).toMatchObject({ groupId: g.id });
    expect(sent.filter((x) => x.type === 'session.updated').map((x) => (x.data as { title: string; groupId: string | null }).groupId)).toEqual([null, g.id]);
    expect((await call('PATCH', `/sessions/${s.id}`, { groupId: 'nope' })).statusCode).toBe(400);
    expect((await call('PATCH', '/sessions/missing', { title: 'x' })).statusCode).toBe(404);
    // список отдаёт и сессии, и группы
    expect((await call('GET', '/sessions')).json()).toMatchObject({ sessions: [{ id: s.id }], groups: [{ id: g.id }] });
  });

  it('удаление группы: сессии в «Без группы», рассылка groups.updated', async () => {
    const { db, sent, mk, call } = await setup();
    const g = (await call('POST', '/groups', { name: 'Идеи' })).json();
    const s = mk('В группе', g.id);
    expect((await call('PATCH', `/groups/${g.id}`, { name: 'Мысли' })).statusCode).toBe(200);
    expect(db.sessionGroups.list()[0]!.name).toBe('Мысли');
    expect((await call('DELETE', `/groups/${g.id}`)).statusCode).toBe(200);
    expect(db.sessions.get(s.id)!.groupId).toBeNull();
    expect(sent.map((x) => x.type)).toContain('groups.updated');
    expect(sent.some((x) => x.type === 'session.updated' && (x.data as { id: string }).id === s.id)).toBe(true);
    expect((await call('DELETE', `/groups/${g.id}`)).statusCode).toBe(404);
  });

  it('PATCH /groups/:id с move меняет порядок', async () => {
    const { db, call } = await setup();
    db.sessionGroups.create('A');
    const b = db.sessionGroups.create('B');
    expect((await call('PATCH', `/groups/${b.id}`, { move: -1 })).statusCode).toBe(200);
    expect(db.sessionGroups.list().map((g) => g.name)).toEqual(['B', 'A']);
  });

  it('папка: только из корней онлайн-машины linux (400), при идущем запуске нельзя сменить (409)', async () => {
    const { db, mk, call, machine } = await setup();
    machine('srv', 'linux', ['/srv/proj']);
    machine('pc', 'win32', ['C:\\work']);
    const s = mk();
    expect((await call('PATCH', `/sessions/${s.id}`, { repoPath: '/etc' })).statusCode).toBe(400);
    expect((await call('PATCH', `/sessions/${s.id}`, { repoPath: 'C:\\work' })).statusCode).toBe(400);
    expect((await call('PATCH', `/sessions/${s.id}`, { repoPath: '/srv/proj' })).json()).toMatchObject({ repoPath: '/srv/proj', machineId: 'srv' });
    db.jobs.create({ taskId: s.taskId });
    expect((await call('PATCH', `/sessions/${s.id}`, { repoPath: '' })).statusCode).toBe(409);
    expect((await call('PATCH', `/sessions/${s.id}`, { title: 'можно' })).statusCode).toBe(200);
  });

  it('поиск возвращает сессию и кусок текста с совпадением', async () => {
    const { db, mk, call } = await setup();
    const s = mk('Разговор');
    db.sessions.addMessage(s.id, 'user', 'Подскажи, как настроить nginx для проксирования вебсокетов');
    mk('Другая');
    const hits = (await call('GET', '/sessions/search?q=nginx')).json();
    expect(hits).toHaveLength(1);
    expect(hits[0].session.id).toBe(s.id);
    expect(hits[0].snippet).toContain('nginx');
  });

  it('GET /sessions/:id: сессия, сообщения, последний запуск, открытые одобрения', async () => {
    const { db, mk, call } = await setup();
    const s = mk();
    db.sessions.addMessage(s.id, 'user', 'привет');
    const jobId = db.jobs.create({ taskId: s.taskId });
    const r = (await call('GET', `/sessions/${s.id}`)).json();
    expect(r.session.id).toBe(s.id);
    expect(r.messages.map((m: { text: string }) => m.text)).toEqual(['привет']);
    expect(r.job.job.id).toBe(jobId);
    expect(r.approvals).toEqual([]);
    expect((await call('GET', '/sessions/missing')).statusCode).toBe(404);
  });

  it('удаление без запуска — 200, затем 404; с активным запуском — остановка и удаление', async () => {
    const { db, sent, stopped, mk, call } = await setup();
    const s = mk();
    const busy = mk('занята');
    db.jobs.create({ taskId: busy.taskId });
    expect((await call('DELETE', `/sessions/${busy.id}`)).statusCode).toBe(200);
    expect(stopped).toEqual([busy.taskId]);
    expect(db.sessions.get(busy.id)).toBeNull();
    expect((await call('DELETE', `/sessions/${s.id}`)).statusCode).toBe(200);
    expect(stopped).toEqual([busy.taskId]);
    expect(sent).toContainEqual({ type: 'session.deleted', data: { id: s.id } });
    expect((await call('DELETE', `/sessions/${s.id}`)).statusCode).toBe(404);
  });
});
