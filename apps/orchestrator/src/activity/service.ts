// Дашборд Activity (6.5): дневные итоги метрик каталога (@kityz/core METRICS) в daily_stats — пересчёт дня целиком,
// ночью за вчера и позавчера, сегодня — на лету, первый запуск — бэкфилл пачками по 30 дней; «Why it stalled» по журналу;
// прогноз лимита; здоровье сервера (health.json сборщика + свои проверки), сэмплы и тревоги с пушами.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  METRICS, TURN_TYPES, addDays, dayBounds, daysBetween, forecastLimit, limitWindows, parseDim, reduceRows, toLocal, type LimitForecast, type MetricSection,
} from '@kityz/core';
import type { AlertRow, Db } from '../db.ts';
import type { MoneyService } from '../money/service.ts';
import type { PushMessage } from '../push.ts';
import { evaluate, reconcile, RULES, type AlertInput } from './alerts.ts';
import { backups, dirSize, fileSize, readHealth, sampleValues } from './health.ts';

export interface ActivityDeps {
  db: Db;
  tz: () => string;
  agentName: (id: string) => string;
  broadcast: (type: string, data: unknown) => void;
  notify: (m: PushMessage) => Promise<number> | void;
  engines: () => { engine: string; state: string; resetAt: string | null }[];
  money: () => MoneyService | null;
  /** Сервер (Linux): папка данных (бэкапы), файл БД, health.json сборщика. null — проверки сервера выключены (ПК). */
  server: { dataDir: string; dbFile: string; healthFile: string } | null;
  shotsDir: string | null;
  vaultGit: boolean;
  /** «Осмотреть батарею» — повторяющийся todo (с моего подтверждения). */
  addTodo?: ((title: string, date: string, repeat: string) => void) | undefined;
  now?: () => number;
}

const DAY = 86_400_000;
const MONEY_SCOPES = new Set(['acc']);
type Rows = { metric: string; dim: string; value: number }[];
export interface ActivityView {
  from: string;
  to: string;
  days: string[];
  computedAt: string | null;
  backfill: { done: number; total: number } | null;
  /** Итог периода по разрезу. */
  totals: Record<string, Record<string, number>>;
  /** Сумма по разрезам за каждый день (sum) или значение дня (avg), по `days`. */
  daily: Record<string, number[]>;
  /** Ряды по дням для каждого значения разреза (метрики с series). */
  series: Record<string, Record<string, number[]>>;
}

export function activityService(d: ActivityDeps) {
  const now = d.now ?? Date.now;
  const today = () => toLocal(now(), d.tz()).date;
  let backfill: { done: number; total: number } | null = null;

  /** Все метрики за местный день. */
  function computeDay(day: string): Rows {
    const b = dayBounds(day, d.tz());
    const params = { ...b, day, now: new Date(now()).toISOString() };
    const out: Rows = [];
    for (const m of METRICS) for (const r of reduceRows(m, d.db.activity.query(m.sql, params) as { dim: unknown; value: unknown }[])) out.push({ metric: m.id, ...r });
    return out;
  }
  function recompute(day: string) {
    d.db.activity.replaceDay(day, computeDay(day));
  }
  const setComputed = () => {
    d.db.settings.set('activity.computedAt', new Date(now()).toISOString());
    d.broadcast('activity.recomputed', { computedAt: d.db.settings.get('activity.computedAt'), backfill });
  };

  /** 00:20 местного: вчера и позавчера (поздние события, запуски через полночь); раз в сутки. */
  function nightly(): boolean {
    const l = toLocal(now(), d.tz());
    if (l.time < '00:20' || d.db.settings.get('activity.nightly') === l.date) return false;
    recompute(addDays(l.date, -1));
    recompute(addDays(l.date, -2));
    d.db.activity.sweep(addDays(l.date, -400));
    d.db.activity.compactSamples(new Date(now() - 14 * DAY).toISOString(), new Date(now() - 180 * DAY).toISOString());
    d.db.settings.set('activity.nightly', l.date);
    setComputed();
    return true;
  }

  /** Первый запуск: вся история пачками по 30 дней, с паузой между пачками; прогресс — на экране. */
  async function runBackfill(batch = 30): Promise<void> {
    if (backfill || d.db.settings.get('activity.backfilled')) return;
    const first = d.db.activity.firstAt();
    const last = addDays(today(), -1);
    const start = first ? (first.length === 10 ? first : toLocal(Date.parse(first), d.tz()).date) : last;
    const days = start <= last ? daysBetween(start, last) : [];
    backfill = { done: 0, total: days.length };
    try {
      for (let i = 0; i < days.length; i += batch) {
        for (const day of days.slice(i, i + batch)) recompute(day);
        backfill = { done: Math.min(days.length, i + batch), total: days.length };
        d.broadcast('activity.recomputed', { computedAt: d.db.settings.get('activity.computedAt'), backfill });
        await new Promise((r) => setImmediate(r));
      }
      d.db.settings.set('activity.backfilled', '1');
      d.db.settings.set('activity.nightly', today()); // вчера уже посчитано
    } finally {
      backfill = null;
      setComputed();
    }
  }

  function view(from: string, to: string, opts: { money?: boolean } = {}): ActivityView {
    const days = daysBetween(from, to);
    const t = today();
    const rows: { day: string; metric: string; dim: string; value: number }[] = d.db.activity.stats(from, to < t ? to : addDays(t, -1));
    if (to >= t && from <= t) for (const r of computeDay(t)) rows.push({ day: t, ...r });
    const idx = new Map(days.map((x, i) => [x, i]));
    const byMetric = new Map<string, typeof rows>();
    for (const r of rows) byMetric.set(r.metric, [...(byMetric.get(r.metric) ?? []), r]);
    const v: ActivityView = { from, to, days, computedAt: d.db.settings.get('activity.computedAt'), backfill, totals: {}, daily: {}, series: {} };
    for (const m of METRICS) {
      if (m.money && opts.money === false) continue;
      const rs = byMetric.get(m.id) ?? [];
      const totals: Record<string, number[]> = {};
      const daily = new Array<number>(days.length).fill(0);
      const daySeen = new Array<number>(days.length).fill(0);
      const series: Record<string, number[]> = {};
      for (const r of rs) {
        const i = idx.get(r.day);
        if (i === undefined) continue;
        (totals[r.dim] ??= []).push(r.value);
        daily[i]! += r.value;
        daySeen[i]! += 1;
        if (m.series) (series[r.dim] ??= new Array<number>(days.length).fill(0))[i] = r.value;
      }
      const round = (x: number) => Math.round(x * 100) / 100;
      v.totals[m.id] = Object.fromEntries(Object.entries(totals).map(([k, xs]) => [k, round(m.agg === 'avg' ? xs.reduce((a, b) => a + b, 0) / xs.length : xs.reduce((a, b) => a + b, 0))]));
      v.daily[m.id] = m.agg === 'avg' ? daily.map((x, i) => (daySeen[i] ? round(x / daySeen[i]!) : 0)) : daily.map(round);
      if (m.series) v.series[m.id] = series;
    }
    return v;
  }

  /** Строки CSV: day, metric, dim, value. Деньги — только с галочкой. */
  function csv(from: string, to: string, o: { section?: MetricSection | undefined; money: boolean }): string {
    const t = today();
    const rows = d.db.activity.stats(from, to < t ? to : addDays(t, -1));
    if (to >= t && from <= t) for (const r of computeDay(t)) rows.push({ day: t, ...r });
    const ok = new Map(METRICS.filter((m) => (!m.money || o.money) && (!o.section || m.section === o.section)).map((m) => [m.id, m]));
    const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    return ['day,metric,dim,value', ...rows.filter((r) => ok.has(r.metric)).map((r) => [r.day, r.metric, q(r.dim), String(r.value)].join(','))].join('\n') + '\n';
  }

  // ---------------- Why it stalled ----------------

  const WAITS = `WITH w AS (SELECT l.subject AS job, l.detail AS code, l.at AS s, coalesce(lead(l.at) OVER (PARTITION BY l.subject ORDER BY l.at, l.id), j.started_at, j.finished_at, $now) AS e
      FROM activity_log l JOIN jobs j ON j.id = l.subject WHERE l.kind = 'wait')
    SELECT w.job, w.code, w.s, w.e, t.title, t.assignee FROM w JOIN jobs j ON j.id = w.job JOIN tasks t ON t.id = j.task_id WHERE w.s < $to AND w.e > $from`;

  /** Лента дня по часам: сколько запусков ждали и почему; события лимитов, офлайн раннеров, пауза. */
  function stalled(day: string) {
    const b = dayBounds(day, d.tz());
    const from = Date.parse(b.from);
    const to = Date.parse(b.to);
    const waits = d.db.activity.query(WAITS, { ...b, now: new Date(now()).toISOString() }).map((r) => ({ job: r.job as string, code: r.code as string, s: Date.parse(r.s as string), e: Date.parse(r.e as string), title: r.title as string, agent: r.assignee as string }));
    const hours: { hour: string; jobs: number; byCode: Record<string, number> }[] = [];
    for (let h = from; h < to; h += 3_600_000) {
      const he = Math.min(to, h + 3_600_000);
      const byCode: Record<string, number> = {};
      const jobs = new Set<string>();
      for (const w of waits) {
        const m = (Math.min(w.e, he) - Math.max(w.s, h)) / 60_000;
        if (m <= 0) continue;
        byCode[w.code] = Math.round(((byCode[w.code] ?? 0) + m) * 10) / 10;
        jobs.add(w.job);
      }
      hours.push({ hour: toLocal(h, d.tz()).time.slice(0, 2), jobs: jobs.size, byCode });
    }
    const totals: Record<string, number> = {};
    for (const h of hours) for (const [c, m] of Object.entries(h.byCode)) totals[c] = Math.round(((totals[c] ?? 0) + m) * 10) / 10;
    const limits = d.db.activity
      .query(`SELECT e.at, e.type, e.payload, j.engine FROM events e JOIN jobs j ON j.id = e.job_id WHERE e.at >= $from AND e.at < $to AND e.type IN ('limit_reached', 'limit_warning', 'engine_switched') ORDER BY e.at`, b)
      .map((r) => {
        const p = JSON.parse(r.payload as string) as { resetAt?: string; from?: string; to?: string };
        const text = r.type === 'limit_reached' ? `${r.engine} hit the limit${p.resetAt ? `, resets ${toLocal(Date.parse(p.resetAt), d.tz()).time}` : ''}` : r.type === 'limit_warning' ? `${r.engine}: limit is close` : `switched ${p.from} → ${p.to}`;
        return { at: r.at as string, kind: r.type as string, text };
      });
    const logs = d.db.activity.logs(['machine', 'pause'], b.from, b.to).map((l) => ({ at: l.at, kind: l.kind, text: l.kind === 'machine' ? `${l.subject} ${l.detail}` : l.detail === 'on' ? 'queue paused' : 'queue resumed' }));
    const events = [...limits, ...logs].sort((a, b2) => a.at.localeCompare(b2.at)).slice(0, 200);
    const jobs = [...new Map(waits.map((w) => [w.job, w])).values()].slice(0, 50).map((w) => ({ id: w.job, title: w.title, agent: w.agent, code: w.code }));
    return { day, hours, totals, events, jobs };
  }

  // ---------------- движки и прогноз ----------------

  function forecast(engine: string): LimitForecast & { asleepUntil?: string } {
    const since = new Date(now() - 30 * DAY).toISOString();
    const limits = d.db.activity
      .query(`SELECT e.at, json_extract(e.payload, '$.resetAt') AS reset FROM events e JOIN jobs j ON j.id = e.job_id WHERE e.type = 'limit_reached' AND j.engine = $engine AND e.at >= $since ORDER BY e.at`, { engine, since })
      .map((r) => ({ at: Date.parse(r.at as string), resetAt: r.reset ? Date.parse(r.reset as string) : null }));
    const turns = d.db.activity
      .query(`SELECT e.at FROM events e JOIN jobs j ON j.id = e.job_id WHERE e.type IN (${TURN_TYPES.map((x) => `'${x}'`).join(', ')}) AND j.engine = $engine AND e.at >= $since ORDER BY e.at`, { engine, since })
      .map((r) => Date.parse(r.at as string));
    const last = limits.at(-1);
    const reset = last ? (last.resetAt ?? last.at) : -Infinity;
    if (reset > now()) return { kind: 'past', typical: 0, used: 0, asleepUntil: new Date(reset).toISOString() };
    return forecastLimit(limitWindows(limits, turns), turns, now(), reset);
  }

  function enginesView(from: string, to: string) {
    const b = { from: dayBounds(from, d.tz()).from, to: dayBounds(to, d.tz()).to };
    const events = d.db.activity
      .query(`SELECT e.at, e.type, e.payload, j.engine FROM events e JOIN jobs j ON j.id = e.job_id WHERE e.at >= $from AND e.at < $to AND e.type IN ('limit_reached', 'limit_warning', 'engine_switched') ORDER BY e.at DESC LIMIT 200`, b)
      .map((r) => ({ at: r.at as string, type: r.type as string, engine: (r.type === 'engine_switched' ? (JSON.parse(r.payload as string) as { from?: string }).from : r.engine) as string, resetAt: (JSON.parse(r.payload as string) as { resetAt?: string }).resetAt ?? null }));
    return { engines: d.engines().map((e) => ({ ...e, forecast: forecast(e.engine) })), events };
  }

  // ---------------- здоровье ----------------

  function vaultSync(): AlertInput['vaultSync'] {
    if (!d.vaultGit) return null;
    const r = d.db.activity.query(`SELECT (SELECT max(at) FROM vault_sync_log WHERE kind = 'ok') AS ok, (SELECT kind FROM vault_sync_log ORDER BY id DESC LIMIT 1) AS kind, (SELECT min(at) FROM vault_sync_log) AS first`, {})[0] ?? {};
    return r.first ? { lastOkAt: (r.ok as string | null) ?? null, lastKind: (r.kind as string | null) ?? null, since: r.first as string } : null;
  }

  function checks() {
    const t = now();
    const h = d.server ? readHealth(d.server.healthFile, t) : null;
    const machines = d.db.machines.list();
    const offline = d.db.activity.query(`SELECT min(created_at) AS t FROM jobs WHERE status = 'queued' AND wait_code = 'machine_offline'`, {})[0]?.t as string | null;
    const exhausted = Number(d.db.activity.query(`SELECT count(*) AS n FROM jobs WHERE status = 'queued' AND wait_code = 'engine_exhausted'`, {})[0]?.n ?? 0);
    const sites = d.db.browser.sites();
    const loggedOut = sites
      .filter((s) => s.status === 'logged_out')
      .filter((s) => Number(d.db.activity.query(`SELECT count(*) AS n FROM browser_steps WHERE site = $site AND at >= $since`, { site: s.site, since: s.since ?? new Date(t - DAY).toISOString() })[0]?.n ?? 0) > 0);
    const m = d.money();
    const week = m?.week();
    return {
      health: h?.health ?? null,
      healthAgeMin: h ? Math.round(h.ageMin * 10) / 10 : null,
      backup: d.server ? backups(d.server.dataDir) : null,
      db: d.server ? { bytes: fileSize(d.server.dbFile), walBytes: fileSize(`${d.server.dbFile}-wal`) } : null,
      machines: machines.map((x) => ({ id: x.id, name: x.name, online: x.online, lastSeenAt: x.lastSeenAt })),
      offlineQueuedSince: offline ? Date.parse(offline) : null,
      offlineMachines: machines.filter((x) => !x.online).map((x) => x.name),
      exhaustedQueued: exhausted,
      calendars: d.db.cal.sources().map((c) => ({ id: c.id, name: c.name, enabled: c.enabled, errorCount: c.errorCount, lastOkAt: c.lastOkAt, createdAt: c.createdAt })),
      vaultSync: vaultSync(),
      sites,
      sitesLoggedOut: loggedOut.map((s) => ({ site: s.site, since: s.since })),
      moneyOver: week ? week.categories.filter((c) => c.limit && c.spent > c.limit).map((c) => ({ id: c.id, label: c.label, week: week.from })) : [],
    };
  }

  /** Раз в 5 мин: сэмпл здоровья, правила тревог, пуши на открытие. */
  function healthTick(): { opened: AlertRow[]; resolved: AlertRow[] } {
    const t = now();
    const c = checks();
    const fresh = c.healthAgeMin !== null && c.healthAgeMin <= 15 ? c.health : null;
    if (d.server) d.db.activity.sample(new Date(t).toISOString(), sampleValues(fresh, { dbMb: c.db?.bytes ? Math.round(c.db.bytes / 104_857.6) / 10 : null }));
    const samples = d.db.activity.samples(new Date(t - 30 * DAY).toISOString());
    const conds = evaluate({ ...c, now: t, engines: d.engines(), samples, backup: c.backup ? { latestAt: c.backup.latestAt } : null });
    const r = reconcile(d.db, conds, t, (a) => {
      void d.notify({ title: `Kityz: ${RULES[a.rule as keyof typeof RULES]?.title ?? a.rule}`, body: a.text, url: '/#/system/activity', tag: `alert-${a.key}`, urgent: a.severity === 'urgent', kind: 'alert' });
    });
    for (const a of r.opened) d.broadcast('alert.opened', a);
    for (const a of r.resolved) d.broadcast('alert.resolved', a);
    return r;
  }

  function healthView() {
    const c = checks();
    const samples = d.db.activity.samples(new Date(now() - 7 * DAY).toISOString());
    return {
      ...c,
      server: !!d.server,
      sameDiskBackups: !!d.server, // бэкапы в <data>/backups — на том же диске (вне сервера — отдельный шаг)
      replayBytes: d.shotsDir ? dirSize(d.shotsDir) : 0,
      alerts: d.db.alerts.active(),
      history: d.db.alerts.recent(20).filter((a) => a.status === 'resolved'),
      samples,
      batteryTodo: d.db.settings.get('activity.batteryTodo'),
    };
  }

  function snooze(id: string, days: 1 | 7): AlertRow | null {
    const a = d.db.alerts.get(id);
    if (!a || a.status === 'resolved') return null;
    const r = d.db.alerts.update(id, { status: 'snoozed', snoozedUntil: new Date(now() + days * DAY).toISOString() });
    d.broadcast('alert.resolved', r);
    return r;
  }

  // ---------------- деньги ----------------

  function moneyView() {
    const m = d.money();
    if (!m) return null;
    const week = m.week();
    const weeks = Array.from({ length: 8 }, (_, i) => m.week(addDays(week.from, -7 * (7 - i)))).map((w) => ({ from: w.from, spent: w.spent, limit: w.limit }));
    const month = m.month(today().slice(0, 7));
    const cats = d.db.money.categories();
    const bySpace: Record<string, { spent: number; cap: number | null }> = {};
    for (const c of cats) {
      if (c.space === 'income') continue;
      const s = (bySpace[c.space] ??= { spent: 0, cap: null });
      s.spent += month.byCategory[c.id] ?? 0;
      if (c.monthlyCapCents !== null) s.cap = (s.cap ?? 0) + c.monthlyCapCents;
    }
    const drafts = m.drafts();
    return { week, weeks, month: { ym: month.ym, spent: month.spent, bySpace }, drafts: drafts.length, uncategorized: drafts.filter((e) => e.category === 'other').length };
  }

  // ---------------- агентам и недельному обзору ----------------

  const PERIOD_DAYS = { today: 1, '7d': 7, '30d': 30, '90d': 90 } as const;
  function range(period: keyof typeof PERIOD_DAYS) {
    const t = today();
    return { from: addDays(t, -(PERIOD_DAYS[period] - 1)), to: t };
  }
  const sum = (o: Record<string, number> | undefined, f: (dim: Record<string, string>) => boolean = () => true) => Object.entries(o ?? {}).filter(([k]) => f(parseDim(k))).reduce((n, [, v]) => n + v, 0);
  const by = (o: Record<string, number> | undefined, key: string) => {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(o ?? {})) {
      const x = parseDim(k)[key] ?? '';
      out[x] = (out[x] ?? 0) + v;
    }
    return out;
  };
  const eur = (c: number) => `€${(c / 100).toFixed(2)}`;
  const fmtMin = (m: number) => (m >= 90 ? `${(m / 60).toFixed(1)} h` : `${Math.round(m)} min`);

  /**
   * activity_summary: тот же каталог, текст до 1 500 символов. Acc — только деньги; остальные (Lead, Life) — без денег.
   */
  function summary(agent: string, period: keyof typeof PERIOD_DAYS = '7d'): string {
    const { from, to } = range(period);
    const money = MONEY_SCOPES.has(agent);
    const v = view(from, to, { money });
    const head = `Activity ${period} (${from}…${to}), from the dashboard catalog:`;
    if (money) {
      const cats = Object.entries(by(v.totals.money_spent, 'category')).sort((a, b) => b[1] - a[1]);
      const merch = Object.entries(by(v.totals.money_merchant, 'merchant')).sort((a, b) => b[1] - a[1]).slice(0, 5);
      const lines = [head, `Spent: ${eur(cats.reduce((n, [, x]) => n + x, 0))}.`, ...cats.map(([c, x]) => `- ${d.db.money.category(c)?.label ?? c} ${eur(x)}`), merch.length ? `Top merchants: ${merch.map(([k, x]) => `${k} ${eur(x)}`).join(', ')}.` : '', `Drafts waiting: ${sum(v.totals.money_drafts)}.`];
      return lines.filter(Boolean).join('\n').slice(0, 1_500);
    }
    const agents = by(v.totals.work_min, 'agent');
    const lines = [head];
    for (const [a, st] of Object.entries(groupAgentStatus(v.totals.jobs)).sort((x, y) => y[1].total - x[1].total)) {
      lines.push(`- ${d.agentName(a)}: ${st.total} runs (${['done', 'failed', 'limit', 'cancelled'].filter((s) => st[s]).map((s) => `${st[s]} ${s}`).join(', ')}), ${fmtMin(agents[a] ?? 0)} of work${sum(v.totals.tool_denied, (x) => x.agent === a) ? `, ${sum(v.totals.tool_denied, (x) => x.agent === a)} tool refusals` : ''}`);
    }
    if (lines.length === 1) lines.push('- No agent runs.');
    const tc = by(v.totals.tasks_created, 'for');
    const tx = by(v.totals.tasks_closed, 'for');
    lines.push(`Tasks: created ${sum(v.totals.tasks_created)} (me ${tc.me ?? 0}, agents ${tc.agents ?? 0}), closed ${sum(v.totals.tasks_closed)} (me ${tx.me ?? 0}, agents ${tx.agents ?? 0}).`);
    const waits = Object.entries(by(v.totals.queue_wait_min, 'code')).sort((a, b) => b[1] - a[1]);
    if (waits.length) lines.push(`Queue waits: ${waits.map(([c, m]) => `${c.replace(/_/g, ' ')} ${fmtMin(m)}`).join(', ')}.`);
    const lim = by(v.totals.limit_events, 'type');
    if (lim.limit_reached) lines.push(`Usage limits reached: ${lim.limit_reached}.`);
    const open = d.db.alerts.active();
    lines.push(open.length ? `Open alerts: ${open.map((a) => a.text).join('; ')}.` : 'Server: all good.');
    return lines.join('\n').slice(0, 1_500);
  }

  /** Строка недельного обзора 5.5 «Week in numbers». */
  function weekLine(fromDay: string, toDay: string): string | null {
    const v = view(fromDay, toDay, { money: false });
    const st = by(v.totals.jobs, 'status');
    const h = sum(v.totals.work_min) / 60;
    const lim = by(v.totals.limit_events, 'type').limit_reached ?? 0;
    const open = d.db.alerts.active().length;
    if (!sum(v.totals.jobs) && !open) return null;
    return `Activity: agent runs ${st.done ?? 0} done / ${st.failed ?? 0} failed · ${h.toFixed(1)} h of work · ${lim} limit event${lim === 1 ? '' : 's'} · ${open ? `${open} open alert${open === 1 ? '' : 's'}` : 'server all good'}`;
  }

  function jobs(q: { agent: string; from: string; to: string; status?: string | undefined }) {
    const b = { from: dayBounds(q.from, d.tz()).from, to: dayBounds(q.to, d.tz()).to };
    return d.db.activity
      .query(
        `SELECT j.id, j.task_id, t.title, j.status, j.engine, j.finished_at, j.error FROM jobs j JOIN tasks t ON t.id = j.task_id
         WHERE t.assignee = $agent AND j.finished_at >= $from AND j.finished_at < $to ${q.status ? 'AND j.status = $status' : ''} ORDER BY j.finished_at DESC LIMIT 200`,
        { ...b, agent: q.agent, ...(q.status && { status: q.status }) },
      )
      .map((r) => ({ id: r.id as string, taskId: r.task_id as string, title: r.title as string, status: r.status as string, engine: r.engine as string, finishedAt: r.finished_at as string, error: ((r.error as string | null) ?? '').split('\n')[0]!.slice(0, 200) }));
  }

  function batteryTodo(add: boolean) {
    if (d.db.settings.get('activity.batteryTodo')) return d.db.settings.get('activity.batteryTodo');
    if (add) {
      const t = today();
      d.addTodo?.('Inspect the server laptop battery (swelling, heat)', `${t.slice(0, 8)}${t.slice(8) <= '28' ? t.slice(8) : '28'}`, 'FREQ=MONTHLY');
    }
    d.db.settings.set('activity.batteryTodo', add ? 'added' : 'declined');
    return d.db.settings.get('activity.batteryTodo');
  }

  /** Таймер: ночной пересчёт, бэкфилл в фоне, здоровье. */
  function tick() {
    healthTick();
    nightly();
    if (!d.db.settings.get('activity.backfilled')) void runBackfill();
  }

  const samples = (days: number) => d.db.activity.samples(new Date(now() - days * DAY).toISOString());

  return { samples, computeDay, recompute, nightly, runBackfill, view, csv, stalled, forecast, enginesView, checks, healthTick, healthView, snooze, moneyView, summary, weekLine, jobs, batteryTodo, tick, range, backfillState: () => backfill };
}
export type ActivityService = ReturnType<typeof activityService>;

/** jobs по разрезу agent,status → { agent: { total, done, failed, … } }. */
export function groupAgentStatus(totals: Record<string, number> | undefined): Record<string, Record<string, number> & { total: number }> {
  const out: Record<string, Record<string, number> & { total: number }> = {};
  for (const [k, v] of Object.entries(totals ?? {})) {
    const p = parseDim(k);
    const a = (out[p.agent ?? '?'] ??= { total: 0 });
    a.total += v;
    a[p.status ?? '?'] = (a[p.status ?? '?'] ?? 0) + v;
  }
  return out;
}

const LocalDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Period = z.enum(['today', '7d', '30d', '90d']);
const Sections = ['team', 'tasks', 'engines', 'money', 'browser', 'pushes'] as const;

export function activityRoutes(app: FastifyInstance, s: ActivityService) {
  const rangeOf = (q: { period?: z.infer<typeof Period> | undefined; from?: string | undefined; to?: string | undefined }) => {
    const r = s.range(q.period ?? '7d');
    return { from: q.from ?? r.from, to: q.to ?? r.to };
  };
  const Q = z.object({ period: Period.optional(), from: LocalDay.optional(), to: LocalDay.optional(), money: z.enum(['0', '1']).optional() });
  app.get('/activity', async (req) => {
    const q = Q.parse(req.query);
    const { from, to } = rangeOf(q);
    if (from > to || Date.parse(to) - Date.parse(from) > 400 * DAY) throw Object.assign(new Error('from..to: up to 400 days'), { statusCode: 400 });
    return { ...s.view(from, to), engines: s.enginesView(from, to), money: s.moneyView() };
  });
  app.get('/activity/stalled', async (req) => {
    const { day } = z.object({ day: LocalDay.optional() }).parse(req.query);
    return s.stalled(day ?? addDays(s.range('today').to, -1)); // по умолчанию — вчера
  });
  app.get('/activity/health', async () => s.healthView());
  app.get('/activity/samples', async (req) => {
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(180).default(14) }).parse(req.query);
    return s.samples(days);
  });
  app.get('/activity/jobs', async (req) => {
    const q = z.object({ agent: z.string().min(1).max(40), status: z.enum(['done', 'failed', 'limit', 'cancelled']).optional(), period: Period.optional(), from: LocalDay.optional(), to: LocalDay.optional() }).parse(req.query);
    return s.jobs({ agent: q.agent, status: q.status, ...rangeOf(q) });
  });
  app.get('/activity/export.csv', async (req, reply) => {
    const q = Q.extend({ section: z.enum(Sections).optional() }).parse(req.query);
    const { from, to } = rangeOf(q);
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="kityz-activity-${from}-${to}.csv"`)
      .send(s.csv(from, to, { section: q.section, money: q.money === '1' }));
  });
  app.post('/alerts/:id/snooze', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { days } = z.object({ days: z.union([z.literal(1), z.literal(7)]).default(1) }).parse(req.body ?? {});
    return s.snooze(id, days) ?? reply.code(404).send({ error: 'alert not found or already resolved' });
  });
  app.post('/activity/battery-todo', async (req) => ({ batteryTodo: s.batteryTodo(z.object({ add: z.boolean() }).parse(req.body).add) }));
}
