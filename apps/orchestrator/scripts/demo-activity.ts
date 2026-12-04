// Демо-данные дашборда Activity (6.5): 90 дней правдоподобной активности в отдельной БД — для test:ui, скриншотов и GIF README.
// Один «плохой день» (ПК офлайн + лимит Claude), тревога бэкапа, сайт робот-браузера в logged_out; деньги выдуманные.
// Никаких моих данных: всё генерируется. Запуск: npm run demo:activity [-- data/demo-activity.db], потом DB_PATH=… для оркестратора.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { addDays, toInstant, toLocal } from '@kityz/core';
import { openDb } from '../src/db.ts';
import { activityService } from '../src/activity/service.ts';

const TZ = 'Europe/Berlin';
const AGENTS = ['dev', 'design', 'lead', 'life', 'sec', 'legal', 'acc'] as const;
const WAITS = ['machine_offline', 'engine_busy', 'engine_exhausted', 'paused'] as const;

/** Детерминированный ГПСЧ (mulberry32): одинаковые данные при каждом запуске. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function seedDemoActivity(file: string, now = Date.now()) {
  fs.rmSync(file, { force: true });
  for (const x of ['-wal', '-shm']) fs.rmSync(file + x, { force: true });
  const db = openDb(file);
  const raw = new DatabaseSync(file);
  const r = rng(42);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const iso = (ms: number) => new Date(ms).toISOString();
  const ins = (table: string, row: Record<string, unknown>) => {
    const k = Object.keys(row);
    raw.prepare(`INSERT INTO ${table} (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`).run(...(Object.values(row) as never[]));
  };
  const today = toLocal(now, TZ).date;
  const badDay = addDays(today, -1); // «почему вчера всё стояло»
  let n = 0;
  let seq = 0;
  raw.exec('BEGIN');
  for (let d = 89; d >= 0; d--) {
    const day = addDays(today, -d);
    const at = (h: number, m = 0) => toInstant({ date: day, time: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` }, TZ);
    const bad = day === badDay;
    const weekend = [0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay());
    const runs = bad ? 3 : Math.round((weekend ? 3 : 9) * (0.6 + r() * 0.8));
    for (let i = 0; i < runs; i++) {
      const agent = pick(AGENTS);
      const id = `demo-${++n}`;
      const created = at(8 + Math.floor(r() * 12), Math.floor(r() * 60));
      if (created > now) continue;
      const wait = bad ? 4 * 3_600_000 + r() * 3_600_000 : r() < 0.3 ? r() * 40 * 60_000 : 0;
      const started = created + wait;
      const minutes = 4 + r() * 50;
      const finished = Math.min(started + minutes * 60_000, now);
      const status = bad && i === 2 ? 'limit' : r() < 0.08 ? 'failed' : r() < 0.03 ? 'cancelled' : 'done';
      const engine = r() < 0.75 ? 'claude' : 'codex';
      ins('tasks', { id, title: pick(['Add median()', 'Fix the flaky test', 'Plan the week', 'Review the lease', 'Sort receipts', 'Audit deps', 'Draft a reply', 'Refactor the queue']), assignee: agent, status: status === 'done' ? 'done' : 'backlog', priority: 'normal', created_at: iso(created), updated_at: iso(finished), created_by: 'me' });
      ins('jobs', { id, task_id: id, engine, machine_id: 'home-pc', status, created_at: iso(created), started_at: iso(started), finished_at: iso(finished), error: status === 'failed' ? pick(['tests failed: 2 of 48', 'max turns reached (25)', 'runner restarted']) : null });
      if (wait > 60_000) ins('activity_log', { at: iso(created), kind: 'wait', subject: id, detail: bad ? (i === 2 ? 'engine_exhausted' : 'machine_offline') : pick(WAITS) });
      const turns = Math.round(minutes * (0.6 + r()));
      for (let t = 0; t < turns; t++) ins('events', { job_id: id, seq: seq++, at: iso(started + (t / turns) * (finished - started)), type: pick(['reading', 'editing', 'running']), payload: '{}' });
      ins('events', { job_id: id, seq: seq++, at: iso(finished), type: 'usage', payload: JSON.stringify({ type: 'usage', input: Math.round(turns * 900), output: Math.round(turns * 120), cacheRead: Math.round(turns * 9000), costUsd: Math.round(turns * 0.04 * 100) / 100 }) });
      if (status === 'limit') ins('events', { job_id: id, seq: seq++, at: iso(finished), type: 'limit_reached', payload: JSON.stringify({ type: 'limit_reached', resetAt: iso(finished + 3 * 3_600_000) }) });
      for (let c = 0; c < 1 + Math.floor(r() * 4); c++) {
        const denied = r() < 0.08;
        ins('tool_calls', { job_id: id, agent, tool: pick(['vault_read', 'send_message', 'recall', 'update_status', 'remember']), input: '{}', result: denied ? 'denied' : 'allowed', reason: denied ? pick(['zone health is private', 'not allowed for this agent']) : null, at: iso(started + c * 60_000) });
      }
      if (r() < 0.2) ins('approvals', { id: `${id}-a`, job_id: id, agent, kind: 'approval', text: 'npm install', status: r() < 0.85 ? 'approved' : 'expired', created_at: iso(started + 60_000), expires_at: iso(started + 11 * 60_000), answered_at: iso(started + (2 + r() * 20) * 60_000) });
      if (agent === 'life' && r() < 0.5) {
        for (let s = 0; s < 6; s++) ins('browser_steps', { id: `${id}-b${s}`, job_id: id, task_id: id, agent, at: iso(started + s * 40_000), tool: s === 5 ? 'browser_commit' : 'browser_click', site: pick(['whatsapp', 'telegram', 'mail']), result: s === 5 ? 'asked the owner' : r() < 0.05 ? 'error: element is gone' : 'ok' });
      }
    }
    if (bad) {
      ins('activity_log', { at: iso(at(7, 40)), kind: 'machine', subject: 'home-pc', detail: 'offline' });
      ins('activity_log', { at: iso(at(13, 5)), kind: 'machine', subject: 'home-pc', detail: 'online' });
    }
    for (let p = 0; p < 3 + Math.floor(r() * 6); p++) ins('activity_log', { at: iso(at(9 + p, 10)), kind: 'push', subject: pick(['approval', 'job', 'agent', 'reminder']), detail: pick(['sent', 'sent', 'sent', 'deferred', 'digest']) });
    // деньги — выдуманные суммы
    for (let m = 0; m < (weekend ? 2 : 3); m++) {
      const [cat, merchant] = pick([['groceries', 'Fresh Market'], ['groceries', 'Corner Shop'], ['restaurants_coffee', 'Bean There'], ['transport_extra', 'City Bikes'], ['misc_small', 'Home Bits']] as const);
      ins('money_entries', { id: `demo-m-${day}-${m}`, date: day, amount_cents: Math.round(300 + r() * 3500), amount_eur_cents: Math.round(300 + r() * 3500), merchant, category: cat, space: 'weekly', source: 'manual', status: 'accepted', created_by: 'me', created_at: iso(at(18)) });
    }
  }
  ins('browser_sites', { site: 'telegram', status: 'logged_out', checked_at: iso(now - 3_600_000), status_since: iso(now - 26 * 3_600_000) });
  ins('browser_sites', { site: 'whatsapp', status: 'connected', checked_at: iso(now - 600_000), connected_at: iso(now - 30 * 86_400_000), status_since: iso(now - 30 * 86_400_000) });
  ins('machines', { id: 'home-pc', name: 'Home PC', platform: 'win32', roots: '[]', engines: '["claude","codex"]', online: 1, last_seen_at: iso(now) });
  for (const [id, label] of [['groceries', 4000], ['restaurants_coffee', 2500], ['transport_extra', 1500], ['misc_small', 2000]] as const) raw.prepare('UPDATE money_categories SET weekly_limit_cents = ? WHERE id = ?').run(label, id);
  ins('alerts', { id: 'demo-backup', rule: 'backup', key: 'backup', severity: 'urgent', text: 'Last backup 52 h ago', status: 'open', opened_at: iso(now - 4 * 3_600_000), pushed_at: iso(now - 4 * 3_600_000) });
  raw.exec('COMMIT');
  raw.close();
  const s = activityService({ db, tz: () => TZ, agentName: (id) => id, broadcast: () => {}, notify: () => {}, engines: () => [], money: () => null, server: null, shotsDir: null, vaultGit: false, now: () => now });
  await s.runBackfill();
  db.close();
  return { runs: n };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const file = path.resolve(root, process.argv[2] ?? 'data/demo-activity.db');
  const { runs } = await seedDemoActivity(file);
  console.log(`demo activity: ${runs} runs over 90 days → ${file}\nrun: DB_PATH=${path.relative(root, file)} npm run dev:orchestrator`);
}
