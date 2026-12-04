// Шаг 3.6 на НАСТОЯЩИХ движках в изоляции (WSL): эпик Lead → одобрение плана → Dev по зависимостям → итог; аудит Sec.
//   KITYZ_E2E=1 npx vitest run team.e2e
// Нужны: дистрибутив kityz с логинами claude и codex, C:\work\crew-sandbox смонтирован в /src/crew-sandbox. Тратит лимиты.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@kityz/orchestrator/app';
import { openDb, type Db } from '@kityz/orchestrator/db';
import { startRunner, type Runner } from '../src/runner.ts';
import { deployExec } from '../src/wsl.ts';
import { buildExec } from '../src/bundle.ts';

const REPO = 'C:\\work\\crew-sandbox';
const APP = 'a'.repeat(32);
const auth = { authorization: `Bearer ${APP}` };
const target = { machineId: 'home-pc', repoPath: REPO };
// вывод для отчёта — ещё и в файл: консоль воркера vitest легко потерять
const REPORT = path.join(os.tmpdir(), 'kityz-team-e2e.txt');
const report = (s: string) => (console.log(s), fs.appendFileSync(REPORT, `${s}\n`));

describe.skipIf(!process.env.KITYZ_E2E)('e2e 3.6: эпик Lead и аудит Sec', () => {
  let app: FastifyInstance;
  let db: Db;
  let runner: Runner;
  let tmp: string;
  const pushes: { title: string; body: string }[] = [];
  const wsl = { distro: 'kityz', mounts: { [REPO]: '/src/crew-sandbox' } };

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-team-'));
    await deployExec(wsl, await buildExec());
    db = openDb(':memory:');
    app = await buildApp({
      db,
      appToken: APP,
      runnerTokens: { 'home-pc': 'h'.repeat(32) },
      webDist: null,
      scheduleTickMs: 5_000,
      epics: { debounceMs: 30_000 },
      vapid: { publicKey: 'k', privateKey: 'k', subject: 'mailto:t@example.com' },
      pushSender: async (_s, p) => void pushes.push(JSON.parse(p)),
    });
    db.push.save({ endpoint: 'https://push.example.com/x', keys: { p256dh: 'p', auth: 'a' } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    runner = startRunner({
      url: `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/runner`,
      token: 'h'.repeat(32),
      machineId: 'home-pc',
      name: 'e2e-wsl',
      roots: ['C:\\work'],
      engines: ['claude', 'codex'],
      worktreesDir: path.join(tmp, 'worktrees'),
      runsDir: path.join(tmp, 'runs'),
      scratchDir: path.join(tmp, 'scratch'),
      executor: 'wsl',
      wsl,
      log: () => {},
    });
    await new Promise<void>((r) => runner.once('online', () => r()));
  });
  afterAll(async () => {
    await runner?.stop();
    await app?.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  const post = async (url: string, payload?: object) => (await app.inject({ method: 'POST', url, headers: auth, ...(payload && { payload }) })).json();
  /** «Владелец»: одобряет план (и всё, о чём спросят), отвечает на вопросы первым вариантом. */
  async function owner(stop: () => boolean) {
    while (!stop()) {
      for (const a of (await app.inject({ url: '/approvals?status=pending', headers: auth })).json() as { id: string; kind: string; options: string[] | null }[]) {
        const body = a.kind === 'question' ? { answer: a.options?.[0] ?? 'Use your best judgement.' } : { decision: 'approve' };
        await post(`/approvals/${a.id}/answer`, body);
      }
      await new Promise((r) => setTimeout(r, 3_000));
    }
  }

  it('эпик: план Lead → одно одобрение → Dev по зависимостям → итог Lead', { timeout: 45 * 60_000 }, async () => {
    const epic = await post('/tasks', {
      title: 'Stats in crew-sandbox',
      details: 'Add median() and mode() to src/math.js with tests (node --test), and a README section with usage examples of both.',
      assignee: 'lead',
      kind: 'epic',
      target,
    });
    await post(`/tasks/${epic.id}/run`);
    let stop = false;
    const o = owner(() => stop);
    try {
      await expect.poll(() => db.tasks.get(epic.id)!.status, { timeout: 45 * 60_000, interval: 10_000 }).toMatch(/^(review|blocked|cancelled)$/);
    } finally {
      stop = true;
      await o;
    }
    const kids = db.tasks.children(epic.id);
    const name = (id: string) => kids.find((k) => k.id === id)?.title ?? id;
    report(`Lead plan:\n${db.handoffs.latest(epic.id)?.content ?? '(no handoff)'}`);
    report(`Subtasks:\n${kids.map((k) => `- [${k.status}] ${k.assignee}: ${k.title}${k.dependsOn.length ? ` (after ${k.dependsOn.map(name).join(', ')})` : ''}`).join('\n')}`);
    report(`Lead runs: ${db.jobs.byTask(epic.id).map((j) => `${j.kind}:${j.status}`).join(', ')}`);
    report(`Pushes: ${pushes.map((p) => p.title).join(' | ')}`);
    for (const k of kids) if (k.branch) report(`${k.title}: ${k.branch} ← ${db.jobs.byTask(k.id)[0]?.id ?? ''}`);
    expect(db.tasks.get(epic.id)!.status).toBe('review');
    expect(kids.filter((k) => k.status !== 'cancelled').length).toBeGreaterThanOrEqual(2);
    expect(kids.filter((k) => k.status !== 'cancelled').every((k) => k.status === 'review' || k.status === 'done')).toBe(true);
    expect((await app.inject({ url: '/approvals', headers: auth })).json().filter((a: { kind: string }) => a.kind === 'plan')).toHaveLength(1);
    // порядок: задача стартовала только после своих зависимостей
    for (const k of kids)
      for (const dep of k.dependsOn) {
        const started = db.jobs.byTask(k.id)[0]?.startedAt;
        const depDone = db.jobs.byTask(dep).find((j) => j.status === 'done')?.finishedAt;
        if (started && depDone) expect(Date.parse(started)).toBeGreaterThanOrEqual(Date.parse(depDone));
      }
  });

  it('аудит Sec: только чтение, отчёт таблицей, high/critical → задачи', { timeout: 20 * 60_000 }, async () => {
    const audit = await post('/tasks', { title: 'Security audit of crew-sandbox', details: 'Audit the repository for vulnerabilities and submit your findings.', assignee: 'sec', target });
    const job = await post(`/tasks/${audit.id}/run`);
    let stop = false;
    const o = owner(() => stop);
    try {
      await expect.poll(() => db.jobs.get(job.id)?.status, { timeout: 20 * 60_000, interval: 5_000 }).toMatch(/^(done|failed|cancelled|limit|waiting_approval)$/);
    } finally {
      stop = true;
      await o;
    }
    const reports = db.findings.byTask(audit.id);
    const j = db.jobs.get(job.id)!;
    report(`Sec: ${j.engine} ${j.status}\n${j.summary ?? j.error}`);
    report(`Findings: ${JSON.stringify(reports.map((r) => ({ summary: r.summary, findings: r.findings.map((f) => `${f.severity}: ${f.title} ${f.file ?? ''}`) })), null, 2)}`);
    expect(j.status).toBe('done');
    expect(reports).toHaveLength(1);
    expect(db.tasks.get(audit.id)!.branch).toBeNull(); // ничего не импортировано
  });
});
