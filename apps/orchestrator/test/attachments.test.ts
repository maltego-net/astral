// Вложения (шаг 4.6): приём потоком, 413 без роста памяти, дедуп, квоты, Send (чат / новая задача / задача в работе),
// отдача раннеру только своей активной задаче, превью по подписи, решение одобрения по detailsHash.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@kityz/core';
import { buildApp } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';

const APP_TOKEN = 'a'.repeat(32);
const HOME = 'h'.repeat(32);
const WORK = 'w'.repeat(32);
const auth = { authorization: `Bearer ${APP_TOKEN}` };
const PNG = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex');
let app: FastifyInstance;
let db: Db;
let runner: WebSocket;
let got: any[];
let dir: string;
afterEach(async () => {
  runner?.close();
  await app?.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function start(file?: string) {
  got = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-att-'));
  db = openDb(file ? path.join(dir, file) : ':memory:');
  app = await buildApp({
    db,
    appToken: APP_TOKEN,
    runnerTokens: { 'home-pc': HOME, 'work-pc': WORK },
    webDist: null,
    reminderTickMs: 0,
    scheduleTickMs: 0,
    attachmentsDir: path.join(dir, 'blobs'),
    engineSlots: { claude: { main: 5, fast: 5 }, codex: { main: 5, fast: 5 } },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  runner = new WebSocket(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/runner`.replace('http', 'ws'), { headers: { authorization: `Bearer ${HOME}` } });
  runner.on('message', (d) => got.push(JSON.parse(d.toString())));
  await new Promise((r) => runner.once('open', r));
  const welcome = new Promise((r) => runner.once('message', r));
  runner.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'home-pc', name: 'PC', platform: 'win32', roots: ['D:\\p'], engines: ['claude', 'codex'] }));
  await welcome;
}
const upload = (name: string, body: Buffer, agent = 'dev', extra: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/api/attachments', headers: { ...auth, 'content-type': 'application/octet-stream', 'x-agent': agent, 'x-filename': encodeURIComponent(name), ...extra }, payload: body });
const send = (payload: object) => app.inject({ method: 'POST', url: '/api/attachments/send', headers: auth, payload });
const starts = (taskId: string) => got.filter((m) => m.type === 'job.start' && m.taskId === taskId);

describe('приём', () => {
  it('поток 30 МБ → 413, память почти не растёт, на диске ничего не остаётся', async () => {
    await start();
    // настоящий HTTP с потоком (inject копит тело сам): сервер отвечает 413, не дождавшись конца тела — значит, не копит его
    let left = 30 * 1024 * 1024;
    let leftAtAnswer = -1;
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: (app.server.address() as AddressInfo).port, method: 'POST', path: '/api/attachments', headers: { ...auth, 'content-type': 'application/octet-stream', 'x-agent': 'dev', 'x-filename': 'big.pdf' } },
        (res) => ((leftAtAnswer = left), res.resume(), resolve(res.statusCode ?? 0)),
      );
      req.on('error', reject);
      const chunk = Buffer.alloc(64 * 1024, 0x41);
      const pump = () => {
        while (left > 0) {
          left -= chunk.length;
          if (!req.write(chunk)) return void req.once('drain', pump);
        }
        req.end();
      };
      pump();
    });
    expect(status).toBe(413);
    expect(leftAtAnswer).toBeGreaterThan(0);
    await expect.poll(() => fs.readdirSync(path.join(dir, 'blobs', 'tmp'))).toEqual([]);
  });

  it('SVG под видом PNG → 415; неизвестный агент → 400; дубликат — тот же блоб', async () => {
    await start();
    expect((await upload('cat.png', Buffer.from('<svg onload=alert(1)>'))).statusCode).toBe(415);
    expect((await upload('cat.png', PNG, 'nobody')).statusCode).toBe(400);
    const a = (await upload('a.png', PNG)).json();
    const b = (await upload('b.png', PNG)).json();
    expect(a.sha256).toBe(b.sha256);
    expect(fs.readdirSync(path.join(dir, 'blobs')).filter((f) => f !== 'tmp')).toEqual([a.sha256]);
    expect(fs.readFileSync(path.join(dir, 'blobs', a.sha256))).toEqual(PNG);
  });

  it('квота: 30 загрузок в час → 507', async () => {
    await start();
    for (let i = 0; i < 30; i++) db.attachments.add({ sha256: 'x'.repeat(64), gitBlob: 'y'.repeat(40), size: 1, mime: 'text/plain', name: `${i}.txt`, origName: `${i}.txt`, agentId: 'dev', metaStripped: false });
    const r = await upload('a.png', PNG);
    expect(r.statusCode).toBe(507);
    expect(r.json().error).toMatch(/30 files per hour/);
  });
});

describe('Send', () => {
  it('новая задача: создаётся и запускается с файлом; черновик без Send никуда не идёт', async () => {
    await start();
    const a = (await upload('contract.pdf', Buffer.from('%PDF-1.4 test'), 'life')).json();
    expect(got.filter((m) => m.type === 'job.start')).toHaveLength(0);
    const r = (await send({ ids: [a.id], agent: 'life', text: 'Check the termination clause', target: 'task' })).json();
    expect(db.tasks.get(r.taskId)).toMatchObject({ title: 'Check the termination clause', assignee: 'life' });
    await expect.poll(() => starts(r.taskId).length).toBe(1);
    expect(starts(r.taskId)[0].attachments).toMatchObject([{ id: a.id, name: 'contract.pdf', mime: 'application/pdf' }]);
    expect(starts(r.taskId)[0].prompt).not.toMatch(/data:|base64/);
  });

  it('задача в работе: файл сразу едет раннеру (attachment.deliver), доставка → сообщение агенту с путём', async () => {
    await start();
    const t = (await app.inject({ method: 'POST', url: '/api/tasks', headers: auth, payload: { title: 'Long job', assignee: 'dev' } })).json();
    await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/run`, headers: auth });
    await expect.poll(() => starts(t.id).length).toBe(1);
    const a = (await upload('screen.png', PNG)).json();
    expect((await send({ ids: [a.id], agent: 'dev', text: 'see this', target: 'active' })).statusCode).toBe(200);
    await expect.poll(() => got.find((m) => m.type === 'attachment.deliver')).toMatchObject({ jobId: starts(t.id)[0].jobId, taskId: t.id, attachment: { id: a.id } });
    runner.send(JSON.stringify({ type: 'attachment.delivered', id: a.id, jobId: starts(t.id)[0].jobId, path: `/var/lib/kityz/attachments/${t.id}/screen.png` }));
    await expect.poll(() => db.attachments.get(a.id)?.status).toBe('delivered');
    expect(db.messages.takeInbox('dev', 10).map((m) => m.text)).toEqual([expect.stringMatching(/^New attachment from the owner: \/var\/lib\/kityz\/attachments\/.+screen\.png/)]);
  });
});

describe('отдача', () => {
  it('раннеру — только вложение своей активной задачи; чужому раннеру и без запуска — 403', async () => {
    await start();
    const a = (await upload('a.png', PNG)).json();
    const fetchAs = (token: string) => app.inject({ url: `/api/runner/attachments/${a.id}`, headers: { authorization: `Bearer ${token}` } });
    expect((await fetchAs(HOME)).statusCode).toBe(403); // черновик
    await send({ ids: [a.id], agent: 'dev', text: '', target: 'chat' });
    await expect.poll(() => starts('chat-dev').length).toBe(1);
    const ok = await fetchAs(HOME);
    expect(ok.statusCode).toBe(200);
    expect(ok.rawPayload).toEqual(PNG);
    expect((await fetchAs(WORK)).statusCode).toBe(403);
    expect((await fetchAs(APP_TOKEN)).statusCode).toBe(401);
    runner.send(JSON.stringify({ type: 'job.finished', jobId: starts('chat-dev')[0].jobId, status: 'done', summary: 'ok' }));
    await expect.poll(async () => (await fetchAs(HOME)).statusCode).toBe(403);
  });

  it('мне: картинка по подписанной ссылке без токена (подделка — 403); PDF только скачать, nosniff и sandbox', async () => {
    await start();
    const img = (await upload('a.png', PNG)).json();
    expect((await app.inject({ url: `/api${img.previewUrl}` })).statusCode).toBe(200);
    // подделка — другой первый символ подписи (раньше всегда «X»: при подписи на «X» ссылка не менялась, 1 раз из 64 тест падал)
    expect((await app.inject({ url: `/api${img.previewUrl.replace(/sig=(.)/, (_: string, c: string) => `sig=${c === 'A' ? 'B' : 'A'}`)}` })).statusCode).toBe(403);
    const pdf = (await upload('a.pdf', Buffer.from('%PDF-1.4 x'))).json();
    expect(pdf.previewUrl).toBeUndefined();
    const r = await app.inject({ url: `/api/attachments/${pdf.id}/content`, headers: auth });
    expect(r.headers['content-disposition']).toMatch(/^attachment/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toMatch(/sandbox/);
    expect((await app.inject({ url: `/api/attachments/${pdf.id}/content` })).statusCode).toBe(401);
  });
});

describe('одобрение привязано к содержимому', () => {
  it('подмена details → 409; класс A без хеша → 400; с верным хешем — проходит', async () => {
    await start('test.db'); // файл, а не память: details подменяет второе соединение
    const t = db.tasks.create({ title: 'x', assignee: 'dev' });
    const j = db.jobs.create({ taskId: t.id });
    const mk = (cls: 'A' | 'gray') =>
      db.approvals.create({ jobId: j, agent: 'dev', kind: 'approval', text: 'push kityz/x', details: 'branch kityz/x', taskId: t.id, cls, category: cls === 'A' ? 'push' : 'other', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const decide = (id: string, payload: object) => app.inject({ method: 'POST', url: `/api/approvals/${id}/decide`, headers: auth, payload });
    const a = mk('A');
    expect((await decide(a.id, { decision: 'approve' })).statusCode).toBe(400);
    // я открыл карточку (хеш), а details в базе подменили до клика
    const seen = a.detailsHash;
    const other = new DatabaseSync(path.join(dir, 'test.db'));
    other.prepare('UPDATE approvals SET details = ? WHERE id = ?').run('branch main --force', a.id);
    other.close();
    const changed = await decide(a.id, { decision: 'approve', expectHash: seen });
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({ code: 'changed', error: 'Request changed — review again' });
    expect(db.approvals.get(a.id)!.status).toBe('pending');
    const g = mk('gray');
    expect((await decide(g.id, { decision: 'approve', expectHash: 'f'.repeat(64) })).statusCode).toBe(409);
    expect((await decide(g.id, { decision: 'approve', expectHash: g.detailsHash })).statusCode).toBe(200);
    const b = mk('A');
    expect((await decide(b.id, { decision: 'approve', expectHash: b.detailsHash, scope: 'task' })).statusCode).toBe(400); // класс A — только once
    expect((await decide(b.id, { decision: 'approve', expectHash: b.detailsHash })).statusCode).toBe(200);
    // Windows не удалит открытый файл базы: закрыть после того, как всё остановлено
    runner.close();
    await app.close();
    await new Promise((r) => setTimeout(r, 100));
    db.close();
  });
});
