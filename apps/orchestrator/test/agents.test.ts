import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@kityz/core';
import { buildApp } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';
import { loadAgents } from '../src/personas.ts';
import { MAX_SYSTEM_PROMPT, SAFETY_RULES, STYLE_RULES, buildChatPrompt, buildSystemPrompt } from '../src/prompt.ts';

const REPO = path.resolve(import.meta.dirname, '../../..');
const agents = loadAgents(REPO);
const kevin = agents.get('dev')!;

describe('персоны', () => {
  it('из репо загружаются Lead, Design, Dev, Sec, Life, Legal, Acc и Tutor', () => {
    expect([...agents.keys()]).toEqual(['acc', 'design', 'dev', 'lead', 'legal', 'life', 'sec', 'tutor']);
    // Tutor: веб — встроенный у движка, робот-браузера нет; learn_recent — только у него
    expect(agents.get('tutor')!.persona).toMatchObject({ permissions: { workdir: 'none' }, tools: { create_task_for: ['me'], send_to: ['life', 'me'] } });
    expect(agents.get('tutor')!.persona.tools!.allow).toContain('learn_recent');
    expect(agents.get('tutor')!.persona.tools!.allow.some((t) => t.startsWith('browser_'))).toBe(false);
    expect(agents.get('acc')!.persona).toMatchObject({ name: 'Acc', permissions: { workdir: 'none' }, tools: { create_task_for: [], send_to: ['lead', 'life', 'me'] } });
    expect(agents.get('acc')!.persona.tools!.allow).not.toContain('vault_write');
    expect(agents.get('legal')!.persona).toMatchObject({ name: 'Legal', engines: { preferred: 'codex', fallback: 'claude' }, permissions: { workdir: 'none', needs_approval: expect.arrayContaining(['network']) }, budget: { max_turns_per_task: 40 } });
    expect(agents.get('legal')!.instructions).toMatch(/not a lawyer/);
    expect(agents.get('sec')!.persona).toMatchObject({ name: 'Sec', engines: { preferred: 'claude', fallback: null }, permissions: { workdir: 'readonly' } });
    expect(agents.get('lead')!.persona.permissions.workdir).toBe('readonly');
    expect(agents.get('design')!.instructions).toMatch(/390 px/);
    expect(kevin.persona).toMatchObject({ name: 'Dev', model_tier: 'strong', engines: { preferred: 'claude', fallback: 'codex' } });
    expect(agents.get('life')!.instructions).toMatch(/language of the owner's message/);
  });

  function dir(files: Record<string, string>) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-agents-'));
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      fs.writeFileSync(path.join(d, f), c);
    }
    return d;
  }
  const yaml = fs.readFileSync(path.join(REPO, 'agents.example/dev/persona.yaml'), 'utf8');

  it('битый YAML, неизвестный id, id не как у папки, нет instructions — понятная ошибка', () => {
    expect(() => loadAgents(dir({ 'agents/dev/persona.yaml': 'id: [dev' }))).toThrow(/dev[\\/]persona\.yaml: invalid YAML/);
    expect(() => loadAgents(dir({ 'agents/boss/persona.yaml': yaml.replace('id: dev', 'id: boss'), 'agents/dev/instructions.md': 'x' }))).toThrow(/boss[\\/]persona\.yaml:[\s\S]*id/);
    expect(() => loadAgents(dir({ 'agents/qa/persona.yaml': yaml, 'agents/dev/instructions.md': 'x' }))).toThrow(/must match the folder name "qa"/);
    expect(() => loadAgents(dir({ 'agents/dev/persona.yaml': yaml }))).toThrow(/instructions file not found/);
    expect(() => loadAgents(dir({ 'agents/dev/persona.yaml': `${yaml}\nadmin: true\n`, 'agents/dev/instructions.md': 'x' }))).toThrow(/admin/);
    expect(() => loadAgents(dir({}))).toThrow(/no personas/);
  });
});

describe('system prompt', () => {
  it('персона + instructions + правила + контекст задачи', () => {
    const p = buildSystemPrompt(kevin, { id: 't-1', title: 'Add median()', details: 'with tests' }, 'worktree');
    expect(p).toMatch(/^You are Dev\. Role: Developer/);
    expect(p).toContain(kevin.instructions.trim());
    expect(p).toContain(SAFETY_RULES);
    expect(p).toContain(STYLE_RULES);
    expect(p).toMatch(/- id: t-1\n- title: Add median\(\)\n- workspace: a git clone of the project[\s\S]*- details: with tests/);
    expect(buildSystemPrompt(kevin, { id: 'c', title: 'Chat', details: '' }, 'scratch')).toMatch(/empty temporary folder, read-only/);
  });
  it('длиннее 32 КБ — ошибка', () => {
    expect(() => buildSystemPrompt({ ...kevin, instructions: 'x'.repeat(MAX_SYSTEM_PROMPT) }, { id: 't', title: 't', details: '' }, 'worktree')).toThrow(/limit/);
  });
  it('чат: длинное новое сообщение целиком, длинные старые обрезаны', () => {
    const p = buildChatPrompt([{ author: 'me', text: 'a'.repeat(50_000) }, { author: 'me', text: 'b'.repeat(50_000) }], 'Dev');
    expect(p).toContain(`${'a'.repeat(4_000)}… [cut]`);
    expect(p).not.toContain('a'.repeat(4_001));
    expect(p).toContain('b'.repeat(50_000));
  });
  it('чат: история сверху, новое сообщение отдельно', () => {
    expect(buildChatPrompt([{ author: 'me', text: 'Привет' }, { author: 'life', text: 'Привет!' }, { author: 'me', text: 'Что умеешь?' }], 'Life')).toBe(
      'Conversation so far (oldest first):\n[owner] Привет\n[Life] Привет!\n\nNew message from the owner:\nЧто умеешь?',
    );
  });
});

// --- чат и итоги через настоящий WebSocket (тест играет роль раннера) ---

const APP_TOKEN = 'a'.repeat(32);
const RUNNER_TOKEN = 'h'.repeat(32);
const auth = { authorization: `Bearer ${APP_TOKEN}` };
let app: FastifyInstance;
let db: Db;
let pushes: { title: string; body: string; url: string }[];
afterEach(() => app?.close());

async function start(extra: Partial<Parameters<typeof buildApp>[0]> = {}) {
  db = openDb(':memory:');
  pushes = [];
  app = await buildApp({
    db,
    appToken: APP_TOKEN,
    runnerTokens: { 'home-pc': RUNNER_TOKEN },
    agents,
    modelMap: { claude: { light: 'haiku', medium: 'sonnet', strong: 'sonnet' } },
    webDist: null,
    reminderTickMs: 0,
    vapid: { publicKey: 'k', privateKey: 'k', subject: 'mailto:t@example.com' },
    pushSender: async (_sub, payload) => void pushes.push(JSON.parse(payload)),
    ...extra,
  });
  db.push.save({ endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } });
  await app.listen({ host: '127.0.0.1', port: 0 });
}

/** Раннер-заглушка: подключается, собирает job.start. */
async function fakeRunner(engines = ['claude', 'codex']) {
  const ws = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/runner`, { headers: { authorization: `Bearer ${RUNNER_TOKEN}` } });
  const starts: any[] = [];
  const integrates: any[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'job.start') starts.push(m);
    if (m.type === 'branch.integrate') integrates.push(m);
  });
  await new Promise((r) => ws.once('open', r));
  const welcome = new Promise((r) => ws.once('message', r));
  ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'home-pc', name: 'PC', platform: 'win32', roots: ['C:\\work'], engines }));
  await welcome;
  const finish = (jobId: string, rest: object) => ws.send(JSON.stringify({ type: 'job.finished', jobId, ...rest }));
  return { ws, starts, finish, integrates };
}

const say = (agent: string, text: string) => app.inject({ method: 'POST', url: `/agents/${agent}/messages`, headers: auth, payload: { text } });
const thread = async (agent: string) => (await app.inject({ url: `/agents/${agent}/messages`, headers: auth })).json() as { author: string; text: string }[];

describe('чат с агентом', () => {
  it('сообщение → 202 → job.start в scratch только для чтения → ответ агента в треде', async () => {
    await start();
    const r = await fakeRunner();
    const res = await say('life', 'Привет, что ты умеешь?');
    expect(res.statusCode).toBe(202);
    const { jobId } = res.json();

    await expect.poll(() => r.starts.length).toBe(1);
    expect(r.starts[0]).toMatchObject({ jobId, engine: 'codex', workdir: 'scratch', access: 'read', maxTurns: 40, web: true }); // Life — Codex
    expect(r.starts[0].repoPath).toBeUndefined();
    expect(r.starts[0].systemPrompt).toMatch(/^You are Life/);
    expect(r.starts[0].prompt).toBe('New message from the owner:\nПривет, что ты умеешь?');

    const agentsNow = (await app.inject({ url: '/agents', headers: auth })).json();
    expect(agentsNow.find((a: { id: string }) => a.id === 'life')).toMatchObject({ state: 'working', jobId, engine: 'codex' });

    r.finish(jobId, { status: 'done', summary: 'Помогаю с задачами и планом дня.' });
    await expect.poll(async () => (await thread('life')).length).toBe(2);
    expect(await thread('life')).toMatchObject([
      { author: 'me', text: 'Привет, что ты умеешь?' },
      { author: 'life', text: 'Помогаю с задачами и планом дня.' },
    ]);
    expect((await app.inject({ url: '/agents', headers: auth })).json().find((a: { id: string }) => a.id === 'life').state).toBe('idle');

    // второе сообщение несёт историю
    await say('life', 'Спасибо');
    await expect.poll(() => r.starts.length).toBe(2);
    expect(r.starts[1].prompt).toMatch(/\[owner\] Привет, что ты умеешь\?\n\[Life\] Помогаю[\s\S]*New message from the owner:\nСпасибо$/);
    // служебная задача чата не попадает в список задач
    expect((await app.inject({ url: '/tasks', headers: auth })).json()).toEqual([]);
  });

  it('чаты по темам: свой тред, тема в промпте, ответ — в тот же чат; основной чат их не видит', async () => {
    await start();
    const r = await fakeRunner();
    const c = (await app.inject({ method: 'POST', url: '/agents/life/chats', headers: auth, payload: { name: 'Economics' } })).json();
    expect(c).toEqual({ id: 'economics', name: 'Economics' });
    expect((await app.inject({ method: 'POST', url: '/agents/life/chats', headers: auth, payload: { name: 'Economics' } })).json().id).toBe('economics-2');
    const { jobId } = (await app.inject({ method: 'POST', url: '/agents/life/messages', headers: auth, payload: { text: 'Что такое эластичность?', chat: 'economics' } })).json();
    await expect.poll(() => r.starts.length).toBe(1);
    expect(r.starts[0].prompt).toMatch(/^This chat with the owner is about: Economics\./);
    r.finish(jobId, { status: 'done', summary: 'Чувствительность спроса к цене.' });
    const topic = async () => (await app.inject({ url: '/agents/life/messages?chat=economics', headers: auth })).json() as { author: string }[];
    await expect.poll(async () => (await topic()).length).toBe(2);
    expect(await thread('life')).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/agents/life/messages', headers: auth, payload: { text: 'x', chat: 'nope' } })).statusCode).toBe(404);
    // непрочитанное: ответ в теме — 1, в общем — 0; «прочитано» обнуляет
    const summary = async () => ((await app.inject({ url: '/chats/summary', headers: auth })).json() as { agent: string; unread: number; chats: { id: string; unread: number }[] }[]).find((a) => a.agent === 'life')!;
    await app.inject({ method: 'POST', url: '/chats/read', headers: auth, payload: { thread: 'life:economics' } });
    await new Promise((r) => setTimeout(r, 5)); // отметка и сообщение — не в одну миллисекунду
    db.messages.add({ thread: 'life:economics', author: 'life', text: 'Ещё одна мысль' });
    expect(await summary()).toMatchObject({ unread: 0, chats: [{ id: 'economics', unread: 1 }, { id: 'economics-2', unread: 0 }] });
    expect((await app.inject({ method: 'POST', url: '/chats/read', headers: auth, payload: { thread: 'life:economics' } })).statusCode).toBe(200);
    expect((await summary()).chats[0]!.unread).toBe(0);
    expect((await app.inject({ method: 'POST', url: '/chats/read', headers: auth, payload: { thread: 'life:nope' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: '/agents/life/chats/economics-2', headers: auth })).statusCode).toBe(200);
    expect((await app.inject({ url: '/agents/life/chats', headers: auth })).json()).toEqual([c]);
  });

  it('стоп: машина отвалилась — запуск закрывается сервером, а не висит «starting»; поздний ответ раннера не перезаписывает', async () => {
    await start();
    const r = await fakeRunner();
    const { jobId } = (await say('life', 'Привет')).json();
    await expect.poll(() => r.starts.length).toBe(1);
    r.ws.close();
    await expect.poll(async () => (await app.inject({ url: '/machines', headers: auth })).json().find((m: { id: string }) => m.id === 'home-pc')?.online).toBe(false);
    const res = await app.inject({ method: 'POST', url: `/jobs/${jobId}/cancel`, headers: auth });
    expect(res.json()).toMatchObject({ ok: true, forced: true });
    expect(db.jobs.get(jobId)).toMatchObject({ status: 'cancelled', error: expect.stringMatching(/machine home-pc was offline/) });
    expect((await thread('life')).at(-1)).toMatchObject({ author: 'system', text: expect.stringMatching(/could not reply: cancelled/) });
    expect((await app.inject({ url: '/agents', headers: auth })).json().find((a: { id: string }) => a.id === 'life').state).toBe('idle');
  });

  it('стоп: раннер на связи, но молчит — через время подтверждения запуск закрыт сервером', async () => {
    await start({ stopConfirmMs: 50 });
    const r = await fakeRunner();
    const { jobId } = (await say('life', 'Привет')).json();
    await expect.poll(() => r.starts.length).toBe(1);
    expect((await app.inject({ method: 'POST', url: `/jobs/${jobId}/cancel`, headers: auth })).json()).toEqual({ ok: true });
    await expect.poll(() => db.jobs.get(jobId)?.status).toBe('cancelled');
    // раннер проснулся и прислал итог — запуск остаётся остановленным, второго сообщения нет
    const before = (await thread('life')).length;
    r.finish(jobId, { status: 'done', summary: 'поздно' });
    await new Promise((x) => setTimeout(x, 100));
    expect(db.jobs.get(jobId)?.status).toBe('cancelled');
    expect((await thread('life')).length).toBe(before);
  });

  it('запуск упал → системное сообщение с ошибкой, ничего не теряется', async () => {
    await start();
    const r = await fakeRunner();
    const { jobId } = (await say('life', 'Привет')).json();
    r.finish(jobId, { status: 'failed', error: 'API error 404' });
    await expect.poll(async () => (await thread('life')).at(-1)).toMatchObject({ author: 'system', text: 'Life could not reply: failed — API error 404' });
    expect(pushes).toEqual([]); // ответы чата — без пуша, только итоги задач
  });

  it('никого нет онлайн → сообщение ждёт в очереди (одно на несколько сообщений); неизвестный агент → 404', async () => {
    await start();
    const res = await say('life', 'Привет');
    expect(res.statusCode).toBe(202);
    expect(db.jobs.get(res.json().jobId)).toMatchObject({ status: 'queued', lane: 'fast', wait: { code: 'machine_offline' } });
    expect((await say('life', 'Ты тут?')).json().jobId).toBe(res.json().jobId);
    expect((await thread('life')).map((m) => m.author)).toEqual(['me', 'me']);
    expect((await say('boss', 'x')).statusCode).toBe(404);
  });

  it('кодовая задача Dev: worktree на запись, модель по классу, итог — в его треде', async () => {
    await start();
    const r = await fakeRunner();
    const task = (await app.inject({ method: 'POST', url: '/tasks', headers: auth, payload: { title: 'Add median()', assignee: 'dev', target: { machineId: 'home-pc', repoPath: 'C:\\work\\crew-sandbox' } } })).json();
    const job = (await app.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth })).json();
    await expect.poll(() => r.starts.length).toBe(1);
    expect(r.starts[0]).toMatchObject({ workdir: 'worktree', access: 'write', repoPath: 'C:\\work\\crew-sandbox', engine: 'claude', maxTurns: 80, web: true });
    r.finish(job.id, { status: 'done', summary: 'Added median() and tests.' });
    await expect.poll(async () => (await thread('dev')).at(-1)).toMatchObject({ author: 'dev', text: 'Done: Add median()\n\nAdded median() and tests.' });
    await expect.poll(() => pushes).toEqual([{ title: 'Dev: done', body: 'Add median()', url: `/#/jobs/${job.id}`, tag: job.id, kind: 'job' }]);
  });

  it('модель чата из шапки: движок и модель для запусков чата; Auto — снова как у персоны', async () => {
    await start();
    const r = await fakeRunner();
    const put = (body: object) => app.inject({ method: 'PUT', url: '/agents/dev/chat-model', headers: auth, payload: body });
    expect((await put({ engine: null, model: 'opus' })).statusCode).toBe(400);
    expect((await put({ engine: 'codex', model: '--yolo' })).statusCode).toBe(400);
    expect((await put({ engine: 'codex', model: 'gpt-5-codex', effort: 'turbo' })).statusCode).toBe(400);
    expect((await put({ engine: 'codex', model: 'gpt-5-codex', effort: 'xhigh' })).json()).toEqual({ engine: 'codex', model: 'gpt-5-codex', effort: 'xhigh' });
    expect((await app.inject({ url: '/agents/dev/chat-model', headers: auth })).json()).toEqual({ engine: 'codex', model: 'gpt-5-codex', effort: 'xhigh' });
    const first = (await say('dev', 'Привет')).json();
    await expect.poll(() => r.starts.length).toBe(1);
    expect(r.starts[0]).toMatchObject({ engine: 'codex', model: 'gpt-5-codex', effort: 'xhigh' });
    r.finish(first.jobId, { status: 'done', summary: 'ok' });
    await expect.poll(() => db.jobs.get(first.jobId)?.status).toBe('done');
    await put({ engine: null, model: null });
    await say('dev', 'Ещё');
    await expect.poll(() => r.starts.length).toBe(2);
    expect(r.starts[1]).toMatchObject({ engine: 'claude' });
    expect(r.starts[1].model).toBe('sonnet');
    expect(r.starts[1].effort).toBeUndefined();
  });

  it('движок упёрся в лимит → следующие запуски идут на fallback до сброса', async () => {
    await start();
    const r = await fakeRunner();
    const { jobId } = (await say('dev', 'Привет')).json();
    r.ws.send(JSON.stringify({ type: 'job.event', jobId, seq: 0, at: new Date().toISOString(), event: { type: 'limit_reached', resetAt: new Date(Date.now() + 3_600_000).toISOString() } }));
    r.finish(jobId, { status: 'limit', error: 'usage limit' });
    await expect.poll(() => db.jobs.get(jobId)?.status).toBe('limit');
    await say('dev', 'Ещё раз');
    await expect.poll(() => r.starts.length).toBe(2);
    expect(r.starts[1].engine).toBe('codex');
    expect(r.starts[1].model).toBeUndefined(); // у codex модель выбирает CLI
  });
});

describe('agents.example (6.6)', () => {
  it('нет agents/ — персоны из agents.example/ с теми же ролями и правами', () => {
    const root = path.resolve(import.meta.dirname, '../../..');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-ex-'));
    fs.cpSync(path.join(root, 'agents.example'), path.join(tmp, 'agents.example'), { recursive: true });
    fs.cpSync(path.join(root, 'config'), path.join(tmp, 'config'), { recursive: true });
    const ex = loadAgents(tmp);
    const mine = loadAgents(root);
    expect([...ex.keys()].sort()).toEqual([...mine.keys()].sort());
    for (const [id, a] of ex) expect({ ...a.persona, role: '' }, id).toEqual({ ...mine.get(id)!.persona, role: '' });
  });
});

describe('готовая задача и модель задачи', () => {
  const addTask = async (payload: object) => (await app.inject({ method: 'POST', url: '/tasks', headers: auth, payload })).json();
  const run = async (id: string, payload?: object) => (await app.inject({ method: 'POST', url: `/tasks/${id}/run`, headers: auth, ...(payload && { payload }) })).json();
  const repoTask = () => addTask({ title: 'Add median()', assignee: 'dev', target: { machineId: 'home-pc', repoPath: 'C:\\work\\crew-sandbox' } });
  const status = async (id: string) => (await app.inject({ url: `/tasks/${id}`, headers: auth })).json();

  it('коммит → review → branch.integrate; отказ → blocked с причиной, без пуша владельцу', async () => {
    await start();
    const r = await fakeRunner();
    const task = await repoTask();
    const job = await run(task.id);
    await expect.poll(() => r.starts.length).toBe(1);
    r.finish(job.id, { status: 'done', summary: 'x\n\nCommitted abc1234 to kityz/t.' });
    await expect.poll(() => r.integrates.length).toBe(1);
    expect(r.integrates[0]).toMatchObject({ jobId: job.id, repoPath: 'C:\\work\\crew-sandbox', branch: expect.stringMatching(/^kityz\//) });
    await expect.poll(() => db.tasks.get(task.id)!.status).toBe('review');
    const before = pushes.length;
    r.ws.send(JSON.stringify({ type: 'branch.integrated', jobId: job.id, ok: false, branch: r.integrates[0].branch, error: 'merge conflict with dev: x' }));
    await expect.poll(() => db.tasks.get(task.id)!.status).toBe('blocked');
    expect((await status(task.id)).blockedReason).toMatch(/could not land on dev: merge conflict/);
    expect(pushes.length).toBe(before);
  });

  it('skipped → остаётся review и без сообщений; без коммита интеграции нет', async () => {
    await start();
    const r = await fakeRunner();
    const task = await repoTask();
    const job = await run(task.id);
    await expect.poll(() => r.starts.length).toBe(1);
    r.finish(job.id, { status: 'done', summary: 'x\n\nCommitted abc1234 to kityz/t.' });
    await expect.poll(() => r.integrates.length).toBe(1);
    const count = (await thread('dev')).length;
    r.ws.send(JSON.stringify({ type: 'branch.integrated', jobId: job.id, ok: true, branch: r.integrates[0].branch, skipped: true }));
    await new Promise((d) => setTimeout(d, 50));
    expect(db.tasks.get(task.id)!.status).toBe('review');
    expect((await thread('dev')).length).toBe(count);

    const empty = await repoTask();
    const j2 = await run(empty.id);
    await expect.poll(() => r.starts.length).toBe(2);
    r.finish(j2.id, { status: 'done', summary: 'nothing changed' });
    await expect.poll(() => db.jobs.get(j2.id)!.status).toBe('done');
    expect(r.integrates.length).toBe(1);
  });

  it('две неудачи → класс выше на том же движке; Opus только явным выбором', async () => {
    await start();
    const r = await fakeRunner();
    const task = await addTask({ title: 'Plan the week', assignee: 'life' });
    for (let i = 0; i < 2; i++) {
      const j = await run(task.id, { engine: 'claude' });
      await expect.poll(() => r.starts.length).toBe(i + 1);
      expect(r.starts[i]).toMatchObject({ engine: 'claude', model: 'haiku' });
      r.finish(j.id, { status: 'failed', error: 'boom' });
      await expect.poll(() => db.jobs.get(j.id)!.status).toBe('failed');
    }
    const third = await run(task.id, { engine: 'claude' });
    await expect.poll(() => r.starts.length).toBe(3);
    expect(r.starts[2]).toMatchObject({ engine: 'claude', model: 'sonnet' });
    r.finish(third.id, { status: 'done', summary: 'ok' });
    await expect.poll(() => db.jobs.get(third.id)!.status).toBe('done');

    expect((await app.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth, payload: { model: 'opus' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/tasks/${task.id}/run`, headers: auth, payload: { engine: 'claude', model: '--yolo' } })).statusCode).toBe(400);
    await run(task.id, { engine: 'claude', model: 'opus' });
    await expect.poll(() => r.starts.length).toBe(4);
    expect(r.starts[3]).toMatchObject({ engine: 'claude', model: 'opus' });
  });

  it('подзадача эпика: выше класса — только после одобрения', async () => {
    await start();
    const r = await fakeRunner();
    const epic = db.tasks.create({ title: 'Epic', assignee: 'lead', kind: 'epic' });
    const child = db.tasks.create({ title: 'Child', assignee: 'life', parentId: epic.id });
    for (let i = 0; i < 2; i++) {
      const j = await run(child.id, { engine: 'claude' });
      await expect.poll(() => r.starts.length).toBe(i + 1);
      r.finish(j.id, { status: 'failed', error: 'boom' });
      await expect.poll(() => db.jobs.get(j.id)!.status).toBe('failed');
    }
    await expect.poll(() => db.approvals.byTask(child.id).filter((a) => a.category === 'model_tier').length).toBe(1);
    const third = await run(child.id, { engine: 'claude' });
    await expect.poll(() => r.starts.length).toBe(3);
    expect(r.starts[2].model).toBe('haiku');
    r.finish(third.id, { status: 'done', summary: 'ok' });
    await expect.poll(() => db.jobs.get(third.id)!.status).toBe('done');

    const a = db.approvals.byTask(child.id).find((x) => x.category === 'model_tier')!;
    expect((await app.inject({ method: 'POST', url: `/approvals/${a.id}/answer`, headers: auth, payload: { decision: 'approve' } })).statusCode).toBe(200);
    await run(child.id, { engine: 'claude' });
    await expect.poll(() => r.starts.length).toBe(4);
    expect(r.starts[3].model).toBe('sonnet');
  });
});
