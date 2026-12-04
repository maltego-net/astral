// Шаг 3.6: эпики (план Lead → одно одобрение → выполнение по зависимостям → итог), пробуждения Lead, находки Sec, режимы рабочей копии.
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, type Task } from '@kityz/core';
import { httpApi, type TeamApi } from '@kityz/team-mcp';
import { buildApp } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';
import { createEpics } from '../src/epics.ts';
import { loadAgents } from '../src/personas.ts';
import { workdirFor } from '../src/rights.ts';

const REPO = new URL('../../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const agents = loadAgents(REPO);
const APP_TOKEN = 'a'.repeat(32);
const RUNNER_TOKEN = 'h'.repeat(32);
const auth = { authorization: `Bearer ${APP_TOKEN}` };
const target = { machineId: 'home-pc', repoPath: 'D:\\p\\sandbox' };
let app: FastifyInstance;
let db: Db;
let runner: WebSocket;
let starts: any[];
let pushes: { title: string; body: string; urgent?: boolean }[];
afterEach(async () => {
  runner?.close();
  await app?.close();
});

async function start(epics: { maxSubtasks?: number } = {}) {
  db = openDb(':memory:');
  starts = [];
  pushes = [];
  app = await buildApp({
    db,
    appToken: APP_TOKEN,
    runnerTokens: { 'home-pc': RUNNER_TOKEN },
    webDist: null,
    reminderTickMs: 0,
    scheduleTickMs: 0,
    mcpWaitMs: 100,
    engineSlots: { claude: { main: 5, fast: 5 }, codex: { main: 5, fast: 5 } },
    epics,
    vapid: { publicKey: 'k', privateKey: 'k', subject: 'mailto:t@example.com' },
    pushSender: async (_s, p) => void pushes.push(JSON.parse(p)),
  });
  db.push.save({ endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } });
  await app.listen({ host: '127.0.0.1', port: 0 });
  runner = new WebSocket(`${base().replace('http', 'ws')}runner`, { headers: { authorization: `Bearer ${RUNNER_TOKEN}` } });
  runner.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === 'job.start') starts.push(m);
  });
  await new Promise((r) => runner.once('open', r));
  const welcome = new Promise((r) => runner.once('message', r));
  runner.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'home-pc', name: 'PC', platform: 'win32', roots: ['D:\\p'], engines: ['claude', 'codex'] }));
  await welcome;
}
const base = () => `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/`;
const post = (url: string, payload?: object) => app.inject({ method: 'POST', url: `/api${url}`, headers: auth, ...(payload && { payload }) });
const get = async <T = any>(url: string): Promise<T> => (await app.inject({ url: `/api${url}`, headers: auth })).json();
const task = (id: string) => db.tasks.get(id)!;

/** Дождаться job.start задачи; вернуть его и клиент Team MCP запуска. */
async function started(taskId: string, n = 1): Promise<{ s: any; api: TeamApi }> {
  await expect.poll(() => starts.filter((x) => x.taskId === taskId).length).toBeGreaterThanOrEqual(n);
  const s = starts.filter((x) => x.taskId === taskId)[n - 1];
  return { s, api: httpApi(base(), s.mcpToken) };
}
async function finish(jobId: string, status = 'done', summary = 'ok') {
  runner.send(JSON.stringify({ type: 'job.finished', jobId, status, summary }));
  await expect.poll(() => db.jobs.get(jobId)?.status).not.toBe('running');
}
const idOf = (reply: string) => /([0-9a-f-]{36})/.exec(reply)![1]!;

describe('режим рабочей копии', () => {
  it('персона задаёт режим, задача может только ужесточить', () => {
    const p = (id: string) => agents.get(id as never)!.persona;
    expect(workdirFor(p('dev'), { target, kind: 'task' })).toBe('worktree');
    expect(workdirFor(p('dev'), { target, kind: 'review' })).toBe('ephemeral');
    expect(workdirFor(p('sec'), { target, kind: 'task' })).toBe('readonly');
    expect(workdirFor(p('sec'), { target, kind: 'review' })).toBe('readonly'); // ревью не ослабляет readonly
    expect(workdirFor(p('lead'), { target, kind: 'epic' })).toBe('readonly');
    expect(workdirFor(p('life'), { target, kind: 'task' })).toBe('readonly'); // none + репо
    expect(workdirFor(p('dev'), { target: null, kind: 'task' })).toBe('scratch');
  });

  it('аудит Sec: job.start readonly + read, без ветки', async () => {
    await start();
    const t = (await post('/tasks', { title: 'Audit sandbox', assignee: 'sec', target })).json();
    await post(`/tasks/${t.id}/run`);
    const { s } = await started(t.id);
    expect(s).toMatchObject({ workdir: 'readonly', access: 'read', engine: 'claude', repoPath: target.repoPath });
    expect(s.branch).toBeUndefined();
    expect(s.systemPrompt).toMatch(/temporary read-only clone/);
  });
});

describe('эпик', () => {
  it('план → одно одобрение → по зависимостям → итог Lead; снятая галочкой задача не запускается', async () => {
    await start();
    const epic = (await post('/tasks', { title: 'Stats module', details: 'median(), mode() and a README page', assignee: 'lead', kind: 'epic', target })).json();
    await post(`/tasks/${epic.id}/run`);
    const plan = await started(epic.id);
    expect(plan.s).toMatchObject({ workdir: 'readonly', access: 'read' });
    expect(plan.s.prompt).toMatch(/plan this epic[\s\S]*At most 8 tasks/);

    const t1 = idOf(await plan.api('create_task', { assignee: 'dev', title: 'Add median()' }));
    const t2 = idOf(await plan.api('create_task', { assignee: 'dev', title: 'Add mode()', depends_on: [t1] }));
    const t3 = idOf(await plan.api('create_task', { assignee: 'design', title: 'README page with examples', depends_on: [t1, t2] }));
    // auto_run агент выставить не может (схема), чужие зависимости — тоже
    await expect(plan.api('create_task', { assignee: 'dev', title: 'Sneaky', auto_run: true } as never)).rejects.toThrow(/auto_run|Unrecognized/i);
    const other = (await post('/tasks', { title: 'Unrelated', assignee: 'dev', target })).json();
    await expect(plan.api('create_task', { assignee: 'dev', title: 'Bad dep', depends_on: [other.id] })).rejects.toThrow(/not a subtask of this epic/);

    // proposed — не в очереди и не запускаются
    expect([t1, t2, t3].map((id) => task(id).status)).toEqual(['proposed', 'proposed', 'proposed']);
    expect(task(t2).dependsOn).toEqual([t1]);
    expect((await get<any[]>('/queue')).length).toBe(0);
    // сообщение Lead от Dev его не будит
    const k = (await post('/tasks', { title: 'Side', assignee: 'dev', target })).json();
    await post(`/tasks/${k.id}/run`);
    const kevin = await started(k.id);
    await kevin.api('send_message', { to: 'lead', text: 'FYI' });
    await finish(kevin.s.jobId);

    const before = starts.length;
    await finish(plan.s.jobId, 'done', 'Planned 3 tasks.');
    const approvals = await get<any[]>('/approvals?status=pending');
    expect(approvals).toMatchObject([{ kind: 'plan', category: 'plan', taskId: epic.id }]);
    expect(pushes.filter((p) => /the plan is ready/.test(p.title))).toHaveLength(1);
    expect(pushes.some((p) => /Lead: done/.test(p.title))).toBe(false);
    expect(starts.length).toBe(before); // ничего само не стартовало

    expect((await post(`/approvals/${approvals[0].id}/answer`, { decision: 'approve', exclude: [t3] })).statusCode).toBe(200);
    expect(task(t3).status).toBe('cancelled');
    expect(task(t1)).toMatchObject({ autoRun: true });
    const j1 = await started(t1);
    expect(task(t2)).toMatchObject({ status: 'backlog', blockedReason: 'depends_on: Add median()' });
    expect(starts.some((x) => x.taskId === t2)).toBe(false);

    await finish(j1.s.jobId, 'done', 'Added median().\n\nCommitted abc1234 to kityz/x.');
    expect(task(t1).status).toBe('review');
    const j2 = await started(t2);
    expect(j2.s.baseBranch).toBe(task(t1).branch); // зависимая задача продолжает работу зависимости, а не начинает с main
    expect(j1.s.baseBranch).toBeUndefined();
    await finish(j2.s.jobId, 'done', 'Added mode().\n\nCommitted def5678 to kityz/y.');

    // всё закрыто → итоговый запуск Lead → эпик на ревью
    const fin = await started(epic.id, 2);
    expect(fin.s.prompt).toMatch(/wrap up[\s\S]*Add median\(\) \(Dev\)\nBranch: kityz\/[\s\S]*Added median\(\)/);
    expect(db.jobs.get(fin.s.jobId)!.kind).toBe('final');
    await finish(fin.s.jobId, 'done', 'Epic done.');
    expect(task(epic.id).status).toBe('review');
    // Lead за эпик: план + итог, без координаций
    expect(db.jobs.byTask(epic.id).map((j) => j.kind)).toEqual(['plan', 'final']);
    expect((await get<any[]>('/approvals')).filter((a) => a.kind === 'plan')).toHaveLength(1);
  });

  it('лимит подзадач; отклонение плана → новое планирование с комментарием; отмена эпика каскадом', async () => {
    await start({ maxSubtasks: 2 });
    const epic = (await post('/tasks', { title: 'Big', assignee: 'lead', kind: 'epic', target })).json();
    await post(`/tasks/${epic.id}/run`);
    const plan = await started(epic.id);
    const a = idOf(await plan.api('create_task', { assignee: 'dev', title: 'A' }));
    await plan.api('create_task', { assignee: 'dev', title: 'B' });
    await expect(plan.api('create_task', { assignee: 'dev', title: 'C' })).rejects.toThrow(/at most 2 subtasks/);
    await finish(plan.s.jobId);
    const [p] = await get<any[]>('/approvals?status=pending');
    expect((await post(`/approvals/${p.id}/answer`, { decision: 'deny', answer: 'Make it one task' })).statusCode).toBe(200);
    expect(task(a).status).toBe('cancelled');
    const replan = await started(epic.id, 2);
    expect(replan.s.prompt).toMatch(/rejected the previous plan[\s\S]*Make it one task/);
    const c = idOf(await replan.api('create_task', { assignee: 'dev', title: 'One task' }));
    await finish(replan.s.jobId);
    const [p2] = await get<any[]>('/approvals?status=pending');
    await post(`/approvals/${p2.id}/answer`, { decision: 'approve' });
    await started(c);

    await app.inject({ method: 'PATCH', url: `/api/tasks/${epic.id}`, headers: auth, payload: { status: 'cancelled' } });
    expect(task(c).status).toBe('cancelled');
  });
});

describe('пробуждения Lead', () => {
  function setup(o: { wakesPerDay?: number } = {}) {
    const d = openDb(':memory:');
    let clock = Date.now();
    const enq: string[] = [];
    const notes: string[] = [];
    const epics = createEpics({
      db: d,
      agents,
      debounceMs: 10 * 60_000,
      ...o,
      now: () => clock,
      enqueue: (t, x) => {
        const id = d.jobs.create({ taskId: t.id, kind: x.kind });
        enq.push(x.kind);
        return { job: d.jobs.get(id)! };
      },
      notify: (m) => void notes.push(m.title),
      addMessage: (m) => ({ id: '1', thread: m.thread, author: m.author, text: m.text, taskId: null, recipient: null, createdAt: '' }),
      broadcast: () => {},
      log: () => {},
    });
    const epic = d.tasks.create({ title: 'E', assignee: 'lead', kind: 'epic', target });
    const kids = ['A', 'B', 'C', 'D', 'E'].map((title) => d.tasks.create({ title, assignee: 'dev', parentId: epic.id, target }, { createdBy: 'lead', status: 'proposed' }));
    d.tasks.approvePlan(
      kids.map((k) => k.id),
      [],
    );
    for (const k of kids) d.tasks.patch(k.id, { status: 'in_progress' }); // уже идут
    const blocked = (k: Task, by: string) => epics.onTaskChanged(d.tasks.patch(k.id, { status: 'blocked' })!, by);
    const finishAll = () => d.jobs.byTask(epic.id).forEach((j) => d.jobs.finish({ type: 'job.finished', jobId: j.id, status: 'done' }));
    return { d, epics, epic, kids, enq, notes, blocked, finishAll, tick: (ms = 0) => ((clock += ms), epics.tick()) };
  }

  it('debounce склеивает 5 событий в одно пробуждение; свои действия Lead его не будят', () => {
    const { epic, kids, enq, blocked, tick, d } = setup();
    blocked(kids[0]!, 'lead'); // Lead сам заблокировал — не событие
    expect(d.epicEvents.pending(epic.id)).toHaveLength(0);
    for (const k of kids) blocked(k, 'dev');
    expect(enq).toEqual([]); // копятся
    tick(5 * 60_000);
    expect(enq).toEqual([]);
    tick(6 * 60_000);
    expect(enq).toEqual(['coordinate']);
    tick(60 * 60_000);
    expect(enq).toEqual(['coordinate']); // события разберёт этот запуск (consume — в промпте), второго нет
  });

  it('лимит пробуждений в сутки → эпик blocked и один пуш', () => {
    const { epic, kids, enq, notes, blocked, finishAll, tick, epics, d } = setup({ wakesPerDay: 2 });
    for (let i = 0; i < 3; i++) {
      blocked(kids[i]!, 'dev');
      tick(11 * 60_000);
      const job = d.jobs.byTask(epic.id).at(-1);
      if (job) epics.prompt(job, d.tasks.get(epic.id)!); // запуск координации забирает события
      finishAll();
    }
    expect(enq).toEqual(['coordinate', 'coordinate']);
    expect(d.tasks.get(epic.id)).toMatchObject({ status: 'blocked' });
    expect(notes.filter((n) => /woke up/.test(n))).toHaveLength(1);
    tick(11 * 60_000);
    expect(notes.filter((n) => /woke up/.test(n))).toHaveLength(1);
  });
});

describe('Sec: находки', () => {
  it('submit_findings: задачи только из high и critical, critical — пуш сразу (urgent); у Dev инструмента нет', async () => {
    await start();
    const audit = (await post('/tasks', { title: 'Audit sandbox', assignee: 'sec', target })).json();
    await post(`/tasks/${audit.id}/run`);
    const { api } = await started(audit.id);
    const ev = { evidence: 'concrete proof', recommendation: 'fix it' };
    expect(
      await api('submit_findings', {
        summary: 'Checked the stats module.',
        findings: [
          { severity: 'critical', title: 'Token in repo', file: 'src/config.js', line: 3, ...ev },
          { severity: 'high', title: 'Shell injection', file: 'src/run.js', line: 10, ...ev },
          { severity: 'medium', title: 'Weak check', ...ev },
          { severity: 'info', title: 'Pin deps', ...ev },
        ],
      }),
    ).toMatch(/4 findings, 2 became tasks/);
    const [report] = await get<any[]>(`/tasks/${audit.id}/findings`);
    expect(report.findings.map((f: any) => !!f.taskId)).toEqual([true, true, false, false]);
    const made = report.findings.filter((f: any) => f.taskId).map((f: any) => task(f.taskId));
    expect(made.map((t: Task) => [t.kind, t.assignee, t.status, t.priority])).toEqual([
      ['finding', 'lead', 'backlog', 'urgent'],
      ['finding', 'lead', 'backlog', 'high'],
    ]);
    expect(pushes.filter((p) => p.urgent)).toEqual([expect.objectContaining({ title: 'Sec: critical vulnerability' })]);
    expect(starts.some((s) => made.some((t: Task) => t.id === s.taskId))).toBe(false); // находки сами не запускаются

    const k = (await post('/tasks', { title: 'Code', assignee: 'dev', target })).json();
    await post(`/tasks/${k.id}/run`);
    const kevin = await started(k.id);
    await expect(kevin.api('submit_findings', { summary: 'x', findings: [] })).rejects.toThrow(/not allowed/);
  });
});

describe('смена движка на ходу', () => {
  it('запуск на Claude → «на Codex»: отмена, продолжение на Codex с handoff', async () => {
    await start();
    const t = (await post('/tasks', { title: 'Add median()', assignee: 'dev', target })).json();
    await post(`/tasks/${t.id}/run`, { engine: 'claude' });
    const first = await started(t.id);
    expect((await post(`/jobs/${first.s.jobId}/switch`, { engine: 'codex' })).statusCode).toBe(202);
    runner.send(JSON.stringify({ type: 'job.finished', jobId: first.s.jobId, status: 'cancelled' }));
    const next = await started(t.id, 2);
    expect(next.s).toMatchObject({ engine: 'codex', switched: { from: 'claude', to: 'codex', reason: 'switched by the owner' } });
  });
});

describe('файл агенту', () => {
  // минимальный PNG: сигнатура + IEND
  const PNG = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex');
  it('загрузка — черновик, ничего не запускается; Send в чат → сообщение и запуск с метаданными файла (без байтов)', async () => {
    await start();
    const res = await app.inject({ method: 'POST', url: '/api/attachments', headers: { ...auth, 'content-type': 'application/octet-stream', 'x-agent': 'dev', 'x-filename': 'cat%20photo.png' }, payload: PNG });
    expect(res.statusCode).toBe(201);
    const a = res.json();
    expect(a).toMatchObject({ status: 'draft', name: 'cat photo.png', mime: 'image/png', taskId: null });
    await new Promise((r) => setTimeout(r, 50));
    expect(starts.filter((x) => x.taskId === 'chat-dev')).toHaveLength(0); // D4: файл сам модель не запускает
    const sent = await app.inject({ method: 'POST', url: '/api/attachments/send', headers: auth, payload: { ids: [a.id], agent: 'dev', text: 'what is on it?', target: 'chat' } });
    expect(sent.statusCode).toBe(200);
    const { s } = await started('chat-dev');
    expect(s.attachments).toEqual([{ id: a.id, name: 'cat photo.png', sha256: a.sha256, gitBlob: a.gitBlob, size: PNG.length, mime: 'image/png', commitAllowed: false }]);
    expect((await get<any[]>('/agents/dev/messages')).map((m) => m.text)).toEqual(['what is on it?\n📎 cat photo.png (1 KB)']);
  });
});
