// Уборка (шаг 3.8): рабочие копии законченных задач, ветки отменённых, старые сырые логи.
// Убираем только то, что есть в БД как наше. Первый запуск — только по кнопке (я смотрю план), дальше — раз в сутки после 04:00.
import { randomUUID } from 'node:crypto';
import type { OrchestratorMessage, RunnerMessage, Task } from '@kityz/core';
import type { Db } from './db.ts';
import { dayStart } from './dispatcher.ts';

type Done = Extract<RunnerMessage, { type: 'cleanup.done' }>;
export interface JanitorOptions {
  /** Рабочая копия отменённой задачи живёт столько дней (RETENTION_DAYS, 7); законченной — убирается сразу. */
  retentionDays?: number | undefined;
  /** Ветка отменённой задачи — столько дней (BRANCH_RETENTION_DAYS, 30). Ветки готовых задач не трогаем: их мержу я. */
  branchRetentionDays?: number | undefined;
  /** Сырые логи запусков (события, вывод CLI, вызовы инструментов) — столько дней (LOG_RETENTION_DAYS, 90). */
  logRetentionDays?: number | undefined;
}
export interface JanitorDeps extends JanitorOptions {
  db: Db;
  send: (machineId: string, m: OrchestratorMessage) => boolean;
  tz: string;
  now?: () => number;
}
interface Item {
  machineId: string;
  repoPath: string;
  taskId: string;
  title: string;
  reason: string;
}

const DAY = 86_400_000;
const lastSha = (db: Db, taskId: string) => {
  for (const j of db.jobs.byTask(taskId).reverse()) {
    const sha = /Committed ([0-9a-f]{7,40})/.exec(j.summary ?? '')?.[1] ?? (j.checkpoint?.ok ? j.checkpoint.sha : undefined);
    if (sha) return sha;
  }
  return null;
};

export function createJanitor(d: JanitorDeps) {
  const now = d.now ?? Date.now;
  const days = (n: number | undefined, def: number) => (n ?? def) * DAY;
  const waiting = new Map<string, (m: Done | null) => void>();

  function plan() {
    const t = now();
    const tasks = d.db.tasks.list({}).filter((x): x is Task & { target: NonNullable<Task['target']> } => !!x.target);
    const age = (x: Task) => t - Date.parse(x.updatedAt);
    const item = (x: Task & { target: NonNullable<Task['target']> }, reason: string): Item => ({ machineId: x.target.machineId, repoPath: x.target.repoPath, taskId: x.id, title: x.title, reason });
    const workspaces = tasks
      .filter((x) => !d.db.janitor.done('workspace', x.id))
      .flatMap((x) =>
        x.status === 'done' ? [item(x, 'task done')] : x.status === 'cancelled' && age(x) > days(d.retentionDays, 7) ? [item(x, `cancelled ${Math.floor(age(x) / DAY)} days ago`)] : [],
      );
    const branches = tasks
      .filter((x) => x.status === 'cancelled' && x.branch && age(x) > days(d.branchRetentionDays, 30) && !d.db.janitor.done('branch', x.branch))
      .flatMap((x) => {
        const sha = lastSha(d.db, x.id);
        return sha ? [{ ...item(x, `cancelled ${Math.floor(age(x) / DAY)} days ago`), branch: x.branch!, sha }] : [];
      });
    const logsBefore = new Date(t - days(d.logRetentionDays, 90)).toISOString();
    return { workspaces, branches, logs: { before: logsBefore, jobs: d.db.janitor.oldJobs(logsBefore) } };
  }

  async function run(dryRun: boolean) {
    const p = plan();
    const machines = new Set([...p.workspaces, ...p.branches].map((x) => x.machineId));
    const results: Done['results'] = [];
    const offline: string[] = [];
    for (const machineId of machines) {
      const requestId = randomUUID();
      const reply = new Promise<Done | null>((resolve) => {
        waiting.set(requestId, resolve);
        setTimeout(() => resolve(null), 300_000).unref();
      });
      const ws = p.workspaces.filter((x) => x.machineId === machineId);
      const bs = p.branches.filter((x) => x.machineId === machineId);
      if (!d.send(machineId, { type: 'cleanup', requestId, dryRun, workspaces: ws.map((x) => x.taskId), branches: bs.map((x) => ({ repoPath: x.repoPath, branch: x.branch, sha: x.sha })) })) {
        waiting.delete(requestId);
        offline.push(machineId);
        continue;
      }
      const m = await reply;
      waiting.delete(requestId);
      if (!m) {
        offline.push(machineId);
        continue;
      }
      results.push(...m.results);
      if (!dryRun)
        for (const r of m.results) {
          const reason = (r.kind === 'workspace' ? ws.find((x) => x.taskId === r.target) : bs.find((x) => x.branch === r.target))?.reason ?? '';
          d.db.janitor.log({ kind: r.kind, target: r.target, reason, bytes: r.bytes, ok: r.ok, error: r.error });
        }
    }
    let purged = 0;
    if (!dryRun) {
      purged = d.db.janitor.purgeLogs(p.logs.before);
      d.db.vault.pruneAudit(new Date(now() - days(d.retentionDays, 7)).toISOString()); // аудит vault (5.1) — RETENTION_DAYS
      if (purged) d.db.janitor.log({ kind: 'logs', target: `jobs before ${p.logs.before.slice(0, 10)}`, reason: 'log retention', ok: true });
      d.db.settings.set('janitor.confirmed', '1');
      d.db.settings.set('janitor.lastRun', new Date(now()).toISOString());
    }
    return { dryRun, plan: p, results, offline, purgedRows: purged };
  }

  return {
    plan,
    run,
    onDone(m: Done) {
      waiting.get(m.requestId)?.(m);
    },
    /** Раз в сутки после 04:00 по USER_TZ — только после первого подтверждённого запуска. */
    tick() {
      if (d.db.settings.get('janitor.confirmed') !== '1') return;
      const today = dayStart(d.tz, now());
      const last = Date.parse(d.db.settings.get('janitor.lastRun') ?? '') || 0;
      if (now() - today >= 4 * 3_600_000 && last < today) void run(false);
    },
    status: () => ({ confirmed: d.db.settings.get('janitor.confirmed') === '1', lastRun: d.db.settings.get('janitor.lastRun'), log: d.db.janitor.list() }),
  };
}
