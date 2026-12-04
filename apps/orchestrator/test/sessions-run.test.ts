// Запуск ответа сессии (U7): кадр job.start, один ответ за раз, итог в чат, стоп, потерянные запуски, парковка, пуш — на поддельном раннере.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { app, call, cancels, close, connect, db, finish, job, runner, start, starts } from './helpers.ts';

const FOLDER = '/srv/proj';
let ui: WebSocket | undefined;
afterEach(async () => {
  ui?.close();
  ui = undefined;
  await close();
});

const server = async (opts: Parameters<typeof start>[0] = {}) => {
  await start(opts);
  await connect(['claude', 'codex'], { platform: 'linux', roots: [FOLDER] });
};
const body = (over: object = {}) => ({ text: 'Почини логин', engine: 'claude', model: 'sonnet', effort: 'high', ...over });
/** Новая сессия: первое сообщение уже в работе, раннер получил job.start. */
const open = async (over: object = {}) => {
  const r = await call('POST', '/sessions', body(over));
  expect(r.statusCode, r.body).toBe(201);
  const out = r.json() as { session: { id: string; taskId: string; title: string }; message: { id: string; text: string }; job: { id: string } };
  await expect.poll(() => starts.some((s) => s.jobId === out.job.id)).toBe(true);
  return out;
};
const startOf = (jobId: string) => starts.find((s) => s.jobId === jobId);
const say = (id: string, text: string) => call('POST', `/sessions/${id}/messages`, { text });
const approval = (jobId: string) => db.approvals.create({ jobId, agent: 'session', kind: 'permission', text: 'rm -r build', cls: 'gray', expiresAt: new Date(Date.now() + 60_000).toISOString() });
const statusOf = (id: string) => db.approvals.get(id)!.status;
/** Живые дельты UI, как их видит браузер. */
const watch = async () => {
  const { ticket } = (await call('POST', '/ui/ticket')).json() as { ticket: string };
  ui = new WebSocket(`ws://127.0.0.1:${(app!.server.address() as AddressInfo).port}/ui?ticket=${ticket}`);
  const frames: { type: string; data: any }[] = [];
  ui.on('message', (d) => frames.push(JSON.parse(d.toString())));
  await new Promise((r) => ui!.once('open', r));
  return frames;
};

describe('запуск сессии', () => {
  it('первое сообщение создаёт сессию без папки: полоса session, scratch, без MCP, промпт с сообщением', async () => {
    await server();
    const { session, job: j } = await open({ text: 'Почини логин\nподробности ниже' });
    expect(session.title).toBe('Почини логин');
    expect(job(j.id)).toMatchObject({ lane: 'session', status: 'running', engine: 'claude' });
    const s = startOf(j.id);
    expect(s).toMatchObject({ taskId: session.taskId, engine: 'claude', workdir: 'scratch', access: 'read', mode: 'edit', model: 'sonnet', effort: 'high', maxTurns: 200, web: true });
    expect(s.prompt).toContain('Почини логин');
    expect(s.systemPrompt).toMatch(/no project folder/i);
    expect(s).not.toHaveProperty('mcpToken');
    expect(s).not.toHaveProperty('repoPath');
    expect(s).not.toHaveProperty('resume');
  });

  it('сессия с папкой: workdir folder, repoPath, mode edit, MCP есть; у сессии заполнена машина', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    expect(db.sessions.get(session.id)).toMatchObject({ repoPath: FOLDER, machineId: 'home-pc' });
    const s = startOf(j.id);
    expect(s).toMatchObject({ workdir: 'folder', repoPath: FOLDER, access: 'write', mode: 'edit', web: false, mcpToken: expect.any(String) });
    expect(s.systemPrompt).toContain(FOLDER);
    expect(s.systemPrompt).toContain('CLAUDE.md');
    expect(s.systemPrompt).toContain('AGENTS.md');
  });

  it('папка не из корней сервера — 400, сессия не создана', async () => {
    await server();
    expect((await call('POST', '/sessions', body({ repoPath: '/etc' }))).statusCode).toBe(400);
    expect(db.sessions.list()).toEqual([]);
  });

  it('план и Codex: без MCP; веб у Codex — только без папки', async () => {
    await server();
    const plan = await open({ repoPath: FOLDER, mode: 'plan' });
    expect(startOf(plan.job.id)).toMatchObject({ workdir: 'folder', access: 'read', mode: 'plan' });
    expect(startOf(plan.job.id)).not.toHaveProperty('mcpToken');
    finish(plan.job.id);
    await expect.poll(() => job(plan.job.id).status).toBe('done');

    const folder = await open({ repoPath: FOLDER, engine: 'codex', model: 'gpt-5.5' });
    expect(startOf(folder.job.id)).toMatchObject({ engine: 'codex', workdir: 'folder', access: 'write', web: false });
    expect(startOf(folder.job.id)).not.toHaveProperty('mcpToken');

    const bare = await open({ engine: 'codex', model: 'gpt-5.5' });
    expect(startOf(bare.job.id)).toMatchObject({ engine: 'codex', workdir: 'scratch', web: true });
    expect(startOf(bare.job.id)).not.toHaveProperty('mcpToken');
  });

  it('один ответ за раз: второе сообщение при идущем и при ждущем в очереди запуске — 409, и без папки тоже; после конца — можно', async () => {
    await server({ engineSlots: { claude: { main: 1, fast: 1, session: 1 } } });
    const a = await open();
    const b = (await call('POST', '/sessions', body())).json() as { session: { id: string }; job: { id: string } };
    expect(job(b.job.id)).toMatchObject({ status: 'queued', wait: { code: 'engine_busy' } });
    expect((await say(a.session.id, 'ещё')).statusCode).toBe(409);
    expect((await say(b.session.id, 'ещё')).statusCode).toBe(409);
    expect(db.sessions.messages(a.session.id).map((m) => m.text)).toEqual(['Почини логин']);
    finish(a.job.id);
    await expect.poll(() => job(b.job.id).status).toBe('running');
    const r = await say(a.session.id, 'ещё');
    expect(r.statusCode, r.body).toBe(202);
    expect(job(r.json().job.id).lane).toBe('session');
    expect(r.json().message.text).toBe('ещё');
  });

  it('done: ответ записан и разослан session.message, сообщение владельца тоже рассылается', async () => {
    await server();
    const { session, job: j } = await open();
    const frames = await watch();
    finish(j.id, 'done', { summary: 'Логин починен' });
    await expect.poll(() => db.sessions.messages(session.id).map((m) => m.text)).toEqual(['Почини логин', 'Логин починен']);
    expect(db.sessions.messages(session.id)[1]).toMatchObject({ role: 'assistant', jobId: j.id });
    await expect.poll(() => frames.filter((f) => f.type === 'session.message').map((f) => f.data.text)).toEqual(['Логин починен']);
    expect(frames.some((f) => f.type === 'agent.updated')).toBe(false);
    const sidebar = () => frames.filter((f) => f.type === 'session.updated').map((f) => f.data.id);
    await expect.poll(sidebar).toEqual([session.id]); // список сессий пересортируется
    const r = await say(session.id, 'спасибо');
    expect(r.statusCode).toBe(202);
    await expect.poll(() => frames.filter((f) => f.type === 'session.message').map((f) => f.data.text)).toEqual(['Логин починен', 'спасибо']);
    await expect.poll(sidebar).toEqual([session.id, session.id]);
  });

  it('следующее сообщение в папке продолжает сессию CLI того же движка; без папки — история', async () => {
    await server();
    const folder = await open({ repoPath: FOLDER });
    finish(folder.job.id, 'done', { summary: 'Готово', sessionId: 'cli-1' });
    await expect.poll(() => job(folder.job.id).status).toBe('done');
    const next = (await say(folder.session.id, 'теперь тесты')).json();
    await expect.poll(() => startOf(next.job.id)).toBeDefined();
    expect(startOf(next.job.id).resume).toEqual({ sessionId: 'cli-1', prompt: 'теперь тесты' });
    expect(startOf(next.job.id).prompt).toContain('Почини логин');

    const bare = await open();
    finish(bare.job.id, 'done', { summary: 'Ответ', sessionId: 'cli-2' });
    await expect.poll(() => job(bare.job.id).status).toBe('done');
    const again = (await say(bare.session.id, 'а ещё?')).json();
    await expect.poll(() => startOf(again.job.id)).toBeDefined();
    expect(startOf(again.job.id)).not.toHaveProperty('resume');
    expect(startOf(again.job.id).prompt).toContain('Ответ');
    expect(startOf(again.job.id).prompt).toContain('а ещё?');
  });

  it('смена движка: без продолжения CLI, в промпте последние 20 сообщений', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    finish(j.id, 'done', { summary: 'first reply', sessionId: 'cli-1' });
    await expect.poll(() => job(j.id).status).toBe('done');
    for (let i = 0; i < 24; i++) db.sessions.addMessage(session.id, i % 2 ? 'assistant' : 'user', `msg-${i}!`);
    expect((await call('PATCH', `/sessions/${session.id}`, { engine: 'codex', model: 'gpt-5.5' })).statusCode).toBe(200);
    const next = (await say(session.id, 'продолжи')).json();
    await expect.poll(() => startOf(next.job.id)).toBeDefined();
    const s = startOf(next.job.id);
    expect(s).toMatchObject({ engine: 'codex', model: 'gpt-5.5' });
    expect(s).not.toHaveProperty('resume');
    // всего 27 сообщений: 19 последних из разговора плюс новое
    expect(s.prompt).toContain('msg-5!');
    expect(s.prompt).not.toContain('msg-4!');
    expect(s.prompt).not.toContain('first reply');
    expect(s.prompt).toContain('New message from the owner:\nпродолжи');
  });

  it('job.finished удалённой сессии не ломает оркестратор и не пишет сообщение: следующая сессия стартует', async () => {
    await server({ scheduleTickMs: 0, engineSlots: { claude: { main: 1, fast: 1, session: 1 } } });
    const a = await open();
    const b = (await call('POST', '/sessions', body())).json() as { job: { id: string } };
    expect(job(b.job.id).status).toBe('queued');
    expect((await call('DELETE', `/sessions/${a.session.id}`)).statusCode).toBe(200);
    finish(a.job.id, 'done', { summary: 'поздний ответ' });
    await expect.poll(() => job(b.job.id).status).toBe('running');
    expect(db.sessions.messages(a.session.id)).toEqual([]);
  });
});

describe('стоп и удаление', () => {
  it('«Стоп» отправляет job.cancel и закрывает открытые одобрения; без запуска — 409', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    const a = approval(j.id);
    const r = await call('POST', `/sessions/${session.id}/stop`);
    expect(r.statusCode, r.body).toBe(202);
    await expect.poll(() => cancels).toEqual([j.id]);
    expect(statusOf(a.id)).toBe('cancelled');
    finish(j.id, 'cancelled');
    await expect.poll(() => job(j.id).status).toBe('cancelled');
    expect((await call('POST', `/sessions/${session.id}/stop`)).statusCode).toBe(409);
  });

  it('«Стоп» снимает запуск из очереди без раннера', async () => {
    await server({ engineSlots: { claude: { main: 1, fast: 1, session: 1 } } });
    await open();
    const b = (await call('POST', '/sessions', body())).json() as { session: { id: string }; job: { id: string } };
    expect((await call('POST', `/sessions/${b.session.id}/stop`)).statusCode).toBe(202);
    expect(job(b.job.id).status).toBe('cancelled');
    expect(cancels).toEqual([]);
  });

  it('«Стоп» на паузе «ждёт тебя»: запуск отменён, одобрение закрыто, можно писать дальше', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    const a = approval(j.id);
    finish(j.id);
    await expect.poll(() => job(j.id).status).toBe('waiting_approval');
    expect((await say(session.id, 'нельзя, идёт ответ')).statusCode).toBe(409);
    expect((await call('POST', `/sessions/${session.id}/stop`)).statusCode).toBe(202);
    expect(job(j.id).status).toBe('cancelled');
    expect(statusOf(a.id)).toBe('cancelled');
    expect(cancels).toEqual([]);
    expect((await say(session.id, 'другое')).statusCode).toBe(202);
  });

  it('удаление работающей сессии останавливает запуск, закрывает одобрения и удаляет сессию (R28)', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    const a = approval(j.id);
    const r = await call('DELETE', `/sessions/${session.id}`);
    expect(r.statusCode, r.body).toBe(200);
    await expect.poll(() => cancels).toEqual([j.id]);
    expect(statusOf(a.id)).toBe('cancelled');
    expect(db.sessions.get(session.id)).toBeNull();
  });

  it('раннер не на связи: стоп и удаление — 409, сессия и одобрение на месте', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    const a = approval(j.id);
    runner!.close();
    await expect.poll(() => db.machines.list()[0]!.online).toBe(false);
    expect((await call('POST', `/sessions/${session.id}/stop`)).statusCode).toBe(409);
    expect((await call('DELETE', `/sessions/${session.id}`)).statusCode).toBe(409);
    expect(db.sessions.get(session.id)).not.toBeNull();
    expect(statusOf(a.id)).toBe('pending');
  });

  it('«Стоп» после продолжения не трогает старый запуск, ответ на который уже дан', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    const a = approval(j.id);
    finish(j.id, 'done', { sessionId: 'cli-1' });
    await expect.poll(() => job(j.id).status).toBe('waiting_approval');
    await call('POST', `/approvals/${a.id}/answer`, { decision: 'approve' });
    await expect.poll(() => db.jobs.byTask(session.taskId).at(-1)!.status).toBe('running');
    expect((await call('POST', `/sessions/${session.id}/stop`)).statusCode).toBe(202);
    expect(job(j.id).status).toBe('waiting_approval');
    await expect.poll(() => cancels).toEqual([db.jobs.byTask(session.taskId).at(-1)!.id]);
  });

  it('«Повторить»: только если последнее сообщение от владельца и ничего не идёт', async () => {
    await server();
    const { session, job: j } = await open();
    expect((await call('POST', `/sessions/${session.id}/retry`)).statusCode).toBe(409);
    finish(j.id, 'failed', { error: 'boom' });
    await expect.poll(() => job(j.id).status).toBe('failed');
    const r = await call('POST', `/sessions/${session.id}/retry`);
    expect(r.statusCode, r.body).toBe(202);
    await expect.poll(() => startOf(r.json().id)).toBeDefined();
    expect(startOf(r.json().id).prompt).toContain('Почини логин');
    expect(db.sessions.messages(session.id)).toHaveLength(1);
    finish(r.json().id, 'done', { summary: 'Готово' });
    await expect.poll(() => db.sessions.messages(session.id)).toHaveLength(2);
    expect((await call('POST', `/sessions/${session.id}/retry`)).statusCode).toBe(409);
  });
});

describe('одобрения и потери', () => {
  it('раннер в hello не прислал запуск: сессия failed, её одобрение закрыто; одобрение агента не тронуто (AE9)', async () => {
    await server();
    const { job: j } = await open({ repoPath: FOLDER });
    const mine = approval(j.id);
    const task = (await call('POST', '/tasks', { title: 'Agent task', assignee: 'dev' })).json() as { id: string };
    const agentJob = (await call('POST', `/tasks/${task.id}/run`, {})).json() as { id: string };
    await expect.poll(() => job(agentJob.id).status).toBe('running');
    const theirs = db.approvals.create({ jobId: agentJob.id, agent: 'dev', kind: 'permission', text: 'x', cls: 'gray', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const frames = await watch();
    await connect(['claude', 'codex'], { platform: 'linux', roots: [FOLDER], activeJobs: [] });
    await expect.poll(() => job(j.id).status).toBe('failed');
    expect(job(agentJob.id).status).toBe('failed');
    expect(statusOf(mine.id)).toBe('cancelled');
    expect(statusOf(theirs.id)).toBe('pending');
    await expect.poll(() => frames.some((f) => f.type === 'approval.updated' && f.data.id === mine.id)).toBe(true);
    expect(frames.some((f) => f.type === 'job.updated' && f.data.id === j.id)).toBe(true);
    expect(frames.some((f) => f.type === 'job.updated' && f.data.id === agentJob.id)).toBe(false);
  });

  it('раннер вернул запуск в activeJobs: сессия идёт дальше', async () => {
    await server();
    const { job: j } = await open();
    await connect(['claude', 'codex'], { platform: 'linux', roots: [FOLDER], activeJobs: [j.id] });
    expect(job(j.id).status).toBe('running');
  });

  it('limit: открытые одобрения закрыты, ответа нет', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    const a = approval(j.id);
    finish(j.id, 'limit', { error: 'usage limit' });
    await expect.poll(() => job(j.id).status).toBe('limit');
    await expect.poll(() => statusOf(a.id)).toBe('cancelled');
    expect(db.sessions.messages(session.id).map((m) => m.role)).toEqual(['user']);
  });

  it('поздний ответ после парковки ставит запуск answer на движке сессии с продолжением CLI (AE7)', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    const a = approval(j.id);
    finish(j.id, 'done', { summary: 'partial', sessionId: 'cli-1' });
    await expect.poll(() => job(j.id).status).toBe('waiting_approval');
    expect(db.sessions.messages(session.id)).toHaveLength(1);
    expect((await call('GET', `/sessions/${session.id}`)).json().approvals).toMatchObject([{ id: a.id, status: 'pending' }]);
    const r = await call('POST', `/approvals/${a.id}/answer`, { decision: 'approve' });
    expect(r.statusCode, r.body).toBe(200);
    await expect.poll(() => db.jobs.byTask(session.taskId)).toHaveLength(2);
    const next = db.jobs.byTask(session.taskId)[1]!;
    await expect.poll(() => startOf(next.id)).toBeDefined();
    expect(job(next.id)).toMatchObject({ kind: 'answer', lane: 'session', prevJobId: j.id, engine: 'claude', status: 'running' });
    const s = startOf(next.id);
    expect(s.resume.sessionId).toBe('cli-1');
    expect(s.resume.prompt).toContain('Continue from where you stopped');
    expect(s.prompt).toContain('Почини логин');
  });

  it('поздний once: продолжение повторяет тот же вызов — allow один раз, на следующий повтор снова вопрос (AE7)', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    const prompt = async (token: string) => {
      const r = await app!.inject({ method: 'POST', url: '/api/mcp/approval_prompt', headers: { authorization: `Bearer ${token}` }, payload: { tool_name: 'Bash', input: { command: 'rm -r build', description: 'clean' }, cwd: FOLDER } });
      expect(r.statusCode, r.body).toBe(200);
      return r.json() as { approvalId?: string; text?: string };
    };
    const { approvalId } = await prompt(startOf(j.id).mcpToken);
    finish(j.id, 'done', { summary: 'partial', sessionId: 'cli-1' });
    await expect.poll(() => job(j.id).status).toBe('waiting_approval');
    expect((await call('POST', `/approvals/${approvalId}/answer`, { decision: 'approve' })).statusCode).toBe(200);
    await expect.poll(() => db.jobs.byTask(session.taskId)).toHaveLength(2);
    const next = db.jobs.byTask(session.taskId)[1]!;
    await expect.poll(() => startOf(next.id)).toBeDefined();
    expect(startOf(next.id).resume.prompt).toContain('rm -r build');
    expect(db.approvals.get(approvalId!)!.taskId).toBeNull(); // кнопка «на задачу» остаётся скрытой
    const token = startOf(next.id).mcpToken;
    expect(JSON.parse((await prompt(token)).text!)).toMatchObject({ behavior: 'allow' });
    expect(await prompt(token)).toHaveProperty('approvalId');
  });

  it('перезапуск только оркестратора: запуск сессии прерван, открытые одобрения закрыты, раннеру job.cancel; агент не тронут (AE9)', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-s-')), 'kityz.db');
    await start({}, file);
    await connect(['claude', 'codex'], { platform: 'linux', roots: [FOLDER] });
    const { session, job: j } = await open({ repoPath: FOLDER });
    const live = approval(j.id);
    const parked = approval(j.id);
    db.approvals.park(j.id, parked.id);
    const task = (await call('POST', '/tasks', { title: 'Agent task', assignee: 'dev' })).json() as { id: string };
    const agentJob = (await call('POST', `/tasks/${task.id}/run`, {})).json() as { id: string };
    await expect.poll(() => job(agentJob.id).status).toBe('running');
    const theirs = db.approvals.create({ jobId: agentJob.id, agent: 'dev', kind: 'permission', text: 'x', cls: 'gray', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    await close();
    await start({}, file);
    expect(job(j.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/restart/) });
    expect(statusOf(live.id)).toBe('cancelled');
    expect(statusOf(parked.id)).toBe('pending');
    expect(job(agentJob.id).status).toBe('running');
    expect(statusOf(theirs.id)).toBe('pending');
    await connect(['claude', 'codex'], { platform: 'linux', roots: [FOLDER], activeJobs: [j.id, agentJob.id] });
    await expect.poll(() => cancels).toEqual([j.id]);
    // итог отмены не должен превратить «прерван» в «остановлен»; кадры идут по порядку
    finish(j.id, 'cancelled');
    finish(agentJob.id);
    await expect.poll(() => job(agentJob.id).status).toBe('waiting_approval'); // у агента открытое одобрение
    expect(job(j.id).status).toBe('failed');
    expect((await call('POST', `/sessions/${session.id}/retry`)).statusCode).toBe(202);
  });

  it('ответ, пришедший пока запуск дописывал ход, тоже продолжает работу', async () => {
    await server();
    const { session, job: j } = await open({ repoPath: FOLDER });
    const a = approval(j.id);
    db.approvals.park(j.id);
    db.approvals.resolve(a.id, 'approved', null);
    finish(j.id, 'done', { sessionId: 'cli-1' });
    await expect.poll(() => db.jobs.byTask(session.taskId)).toHaveLength(2);
    expect(db.jobs.byTask(session.taskId)[1]).toMatchObject({ kind: 'answer', lane: 'session' });
  });
});

describe('пуш', () => {
  const card = { branch: 'main', sha: 'a'.repeat(40), remote: 'git@github.com:me/x.git', commits: 2, stat: ' a.ts | 1 +' };
  const fakeRunner = () => {
    const pushed: any[] = [];
    runner!.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'folder.stat') runner!.send(JSON.stringify({ type: 'folder.stat', requestId: m.requestId, ok: true, ...card }));
      if (m.type === 'folder.push') {
        pushed.push(m);
        runner!.send(JSON.stringify({ type: 'folder.pushed', requestId: m.requestId, ok: m.branch === 'main', ...(m.branch !== 'main' && { error: 'rejected' }) }));
      }
    });
    return pushed;
  };

  it('/push/stat и /push доходят до раннера и возвращают его ответ; при идущем запуске пуш — 409', async () => {
    await server();
    const pushed = fakeRunner();
    const { session, job: j } = await open({ repoPath: FOLDER });
    const push = () => call('POST', `/sessions/${session.id}/push`, { branch: 'main', sha: card.sha, remote: card.remote });
    expect((await call('GET', `/sessions/${session.id}/push/stat`)).json()).toEqual(card);
    expect((await push()).statusCode).toBe(409);
    expect(pushed).toEqual([]);
    finish(j.id);
    await expect.poll(() => job(j.id).status).toBe('done');
    const r = await push();
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(pushed).toMatchObject([{ type: 'folder.push', repoPath: FOLDER, branch: 'main', sha: card.sha, remote: card.remote }]);
    const refused = await call('POST', `/sessions/${session.id}/push`, { branch: 'other', sha: card.sha, remote: card.remote });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain('rejected');
  });

  it('сессия без папки: пушить нечего', async () => {
    await server();
    const { session } = await open();
    expect((await call('GET', `/sessions/${session.id}/push/stat`)).statusCode).toBe(409);
  });
});
