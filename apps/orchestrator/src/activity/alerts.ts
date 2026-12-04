// Тревоги (6.5): правила — чистые функции над снимком состояния; важность — только из таблицы RULES.
// Жизненный цикл (open → resolved / snoozed, пуш на открытие, повтор не чаще раза в 12 ч на правило) — reconcile().
import type { AlertRow, Db } from '../db.ts';
import type { Health } from './health.ts';

export type Severity = 'info' | 'warn' | 'urgent';
const H = 3_600_000;
const MIN = 60_000;
const DAY = 24 * H;

/** Пороги и важность. Другого источника `urgent` нет (блокер ревью). */
export const RULES = {
  backup: { title: 'Backup', levels: [{ over: 30, severity: 'warn' }, { over: 48, severity: 'urgent' }], unit: 'h' },
  disk: { title: 'Disk space', levels: [{ under: 15, severity: 'warn' }, { under: 5, severity: 'urgent' }], unit: '% free' },
  smart: { title: 'Disk health (SMART)', levels: [{ severity: 'urgent' }] },
  unit_down: { title: 'Service down', levels: [{ over: 5, severity: 'urgent' }], unit: 'min' },
  runner_offline: { title: 'Runner offline', levels: [{ over: 30, severity: 'warn' }], unit: 'min' },
  health_stale: { title: 'Health collector', levels: [{ over: 15, severity: 'warn' }], unit: 'min' },
  cpu_temp: { title: 'CPU temperature', levels: [{ over: 85, severity: 'warn' }], unit: '°C for 10 min' },
  battery_temp: { title: 'Battery temperature', levels: [{ over: 45, severity: 'warn' }, { over: 50, severity: 'urgent' }], unit: '°C' },
  battery_wear: { title: 'Battery wear', levels: [{ over: 3, severity: 'warn' }], unit: 'points in 30 days' },
  battery_full: { title: 'Battery at 100 % on AC', levels: [{ over: 7, severity: 'info' }], unit: 'days' },
  calendar: { title: 'Calendar', levels: [{ over: 24, severity: 'warn' }], unit: 'h with errors' },
  vault_sync: { title: 'Vault git sync', levels: [{ over: 24, severity: 'warn' }], unit: 'h without ok, or a conflict' },
  site_logged_out: { title: 'Robot browser site', levels: [{ severity: 'info' }] },
  updates: { title: 'System updates', levels: [{ over: 7, severity: 'info' }], unit: 'days' },
  engine_exhausted: { title: 'Engine at limit', levels: [{ severity: 'info' }] },
  money_week: { title: 'Weekly budget', levels: [{ severity: 'info' }] },
} as const satisfies Record<string, { title: string; levels: readonly { over?: number; under?: number; severity: Severity }[]; unit?: string }>;
export type RuleId = keyof typeof RULES;

export interface Condition {
  rule: RuleId;
  key: string;
  severity: Severity;
  text: string;
}

export interface Sample {
  at: string;
  values: Record<string, number>;
}

export interface AlertInput {
  now: number;
  health: Health | null;
  /** Возраст health.json, мин; null — файла нет (сборщик не поставлен — плитка, не тревога). */
  healthAgeMin: number | null;
  /** null — бэкапы не проверяем (не сервер). */
  backup: { latestAt: string | null } | null;
  /** Запуски в очереди из-за офлайн-машины: самый старый, мс. */
  offlineQueuedSince: number | null;
  offlineMachines: string[];
  engines: { engine: string; state: string }[];
  exhaustedQueued: number;
  calendars: { id: string; name: string; enabled: boolean; errorCount: number; lastOkAt: string | null; createdAt: string }[];
  /** null — git-синхронизация vault выключена. */
  vaultSync: { lastOkAt: string | null; lastKind: string | null; since: string } | null;
  /** Сайты в logged_out, к которым агент обращался после выхода. */
  sitesLoggedOut: { site: string; since: string | null }[];
  /** Сэмплы здоровья за 30 дней (по возрастанию). */
  samples: Sample[];
  moneyOver: { id: string; label: string; week: string }[];
}

/** Важность по таблице: первая ступень — открытие, следующие — выше. */
function level(rule: RuleId, value?: number): Severity | null {
  let out: Severity | null = null;
  for (const l of RULES[rule].levels as readonly { over?: number; under?: number; severity: Severity }[]) {
    if (l.over !== undefined ? value !== undefined && value > l.over : l.under !== undefined ? value !== undefined && value < l.under : true) out = l.severity;
  }
  return out;
}

const hours = (ms: number) => Math.round(ms / H);
const vals = (samples: Sample[], key: string, from: number) => samples.filter((s) => Date.parse(s.at) >= from && typeof s.values[key] === 'number').map((s) => ({ at: Date.parse(s.at), v: s.values[key]! }));

export function evaluate(i: AlertInput): Condition[] {
  const out: Condition[] = [];
  const add = (rule: RuleId, key: string, severity: Severity | null, text: string) => severity && out.push({ rule, key, severity, text });
  const fresh = i.health && i.healthAgeMin !== null && i.healthAgeMin <= 15 ? i.health : null;

  if (i.backup) {
    const age = i.backup.latestAt ? (i.now - Date.parse(i.backup.latestAt)) / H : Infinity;
    add('backup', 'backup', level('backup', age), i.backup.latestAt ? `Last backup ${hours(age * H)} h ago` : 'No backups found');
  }
  if (i.healthAgeMin !== null) add('health_stale', 'health', level('health_stale', i.healthAgeMin), `health.json is ${Math.round(i.healthAgeMin)} min old: the collector is not running`);

  if (fresh) {
    const seen = new Set<string>();
    for (const d of fresh.disks) {
      const pct = d.total ? (d.free / d.total) * 100 : null;
      const id = `${d.total}:${d.free}`; // / и /var/lib/kityz на одном разделе — одна тревога
      if (pct === null || seen.has(id)) continue;
      seen.add(id);
      add('disk', `disk:${d.mount}`, level('disk', pct), `${d.mount}: ${pct.toFixed(1)} % free`);
    }
    const realloc = vals(i.samples, 'smartRealloc', i.now - 30 * DAY);
    const pending = vals(i.samples, 'smartPending', i.now - 30 * DAY);
    for (const s of fresh.smart ?? []) if (s.passed === false) add('smart', `smart:${s.device ?? '?'}`, level('smart'), `${s.device ?? 'disk'}: SMART health check failed`);
    const grew = (k: 'reallocated' | 'pending', hist: { v: number }[]) => hist.length > 0 && (fresh.smart ?? []).reduce((n, x) => n + (x[k] ?? 0), 0) > Math.min(...hist.map((h) => h.v));
    if (grew('reallocated', realloc) || grew('pending', pending)) add('smart', 'smart:sectors', level('smart'), 'Reallocated or pending sectors are growing');
    for (const u of fresh.units) {
      if (!u.installed || u.active === 'active' || u.name === 'kityz-orchestrator' || !u.downSince) continue; // оркестратор — push-direct сборщика
      const min = (i.now - Date.parse(u.downSince)) / MIN;
      add('unit_down', `unit:${u.name}`, level('unit_down', min), `${u.name} is ${u.active ?? 'not active'} for ${Math.round(min)} min`);
    }
    const t = fresh.system.cpuTempC;
    // сэмплы раз в 5 мин: «10 мин подряд» — все за последние 11 мин выше порога, самый старый — не моложе 9 мин
    const recent = vals(i.samples, 'cpuTemp', i.now - 11 * MIN);
    if (t !== null && recent.length >= 2 && recent[0]!.at <= i.now - 9 * MIN) add('cpu_temp', 'cpu', level('cpu_temp', Math.min(t, ...recent.map((r) => r.v))), `CPU at ${t} °C for 10 min`);
    const b = fresh.battery;
    if (b) {
      if (b.tempC !== null) add('battery_temp', 'battery:temp', level('battery_temp', b.tempC), `Battery at ${b.tempC} °C`);
      const old = vals(i.samples, 'batWear', i.now - 30 * DAY).filter((x) => x.at <= i.now - 25 * DAY);
      if (b.wearPct !== null && old.length) {
        const grew = b.wearPct - old[0]!.v;
        add('battery_wear', 'battery:wear', level('battery_wear', grew), `Battery wear +${grew.toFixed(1)} points in 30 days (now ${b.wearPct} %)`);
      }
      const week = i.samples.filter((s) => Date.parse(s.at) >= i.now - 7 * DAY);
      const covered = i.samples.some((s) => Date.parse(s.at) <= i.now - 7 * DAY + H);
      if (b.chargeLimit === null && covered && week.length && week.every((s) => (s.values.batCapacity ?? 0) >= 99 && s.values.acOnline === 1))
        add('battery_full', 'battery:full', level('battery_full', 7.1), 'Battery has stayed at 100 % on AC for a week: set a charge limit (80 %) or remove the battery');
    }
    const u = fresh.updates;
    if (u?.rebootRequired && u.rebootSince) add('updates', 'updates:reboot', level('updates', (i.now - Date.parse(u.rebootSince)) / DAY), 'A reboot has been required for over a week');
    const sec = i.samples.filter((s) => Date.parse(s.at) >= i.now - 7 * DAY);
    if ((u?.security ?? 0) > 0 && i.samples.some((s) => Date.parse(s.at) <= i.now - 7 * DAY + H) && sec.every((s) => (s.values.securityUpdates ?? 0) > 0))
      add('updates', 'updates:security', level('updates', 7.1), `${u!.security} security update${u!.security === 1 ? '' : 's'} pending for over a week`);
  }

  if (i.offlineQueuedSince !== null) {
    const min = (i.now - i.offlineQueuedSince) / MIN;
    add('runner_offline', 'runner', level('runner_offline', min), `${i.offlineMachines.join(', ') || 'Runner'} offline, tasks waiting ${Math.round(min)} min`);
  }
  for (const c of i.calendars) {
    if (!c.enabled || !c.errorCount) continue;
    const since = Date.parse(c.lastOkAt ?? c.createdAt);
    add('calendar', `calendar:${c.id}`, level('calendar', (i.now - since) / H), `${c.name}: failing for ${hours(i.now - since)} h`);
  }
  if (i.vaultSync) {
    const v = i.vaultSync;
    if (v.lastKind === 'conflict') add('vault_sync', 'vault', level('vault_sync', 25), 'Vault git sync: conflict');
    else {
      const age = (i.now - Date.parse(v.lastOkAt ?? v.since)) / H;
      add('vault_sync', 'vault', level('vault_sync', age), `Vault git sync: no successful sync for ${Math.round(age)} h`);
    }
  }
  for (const s of i.sitesLoggedOut) add('site_logged_out', `site:${s.site}`, level('site_logged_out'), `${s.site}: logged out, an agent needs it — connect it in Robot browser`);
  if (i.exhaustedQueued > 0) for (const e of i.engines.filter((x) => x.state === 'exhausted')) add('engine_exhausted', `engine:${e.engine}`, level('engine_exhausted'), `${e.engine} at limit, ${i.exhaustedQueued} waiting`);
  for (const m of i.moneyOver) add('money_week', `money:${m.id}:${m.week}`, level('money_week'), `${m.label}: over the weekly limit`);
  return out;
}

const REPEAT_MS = 12 * H;

/**
 * Снимок условий → таблица alerts: новое — open (+ пуш), ушедшее — resolved (без пуша), снуз истёк — снова open.
 * Пуш по правилу — не чаще раза в 12 ч; рост до urgent — сразу. Возвращает открытые сейчас и что изменилось.
 */
export function reconcile(db: Db, conds: Condition[], now: number, push: (a: AlertRow) => void): { opened: AlertRow[]; resolved: AlertRow[] } {
  const at = new Date(now).toISOString();
  const active = new Map(db.alerts.active().map((a) => [a.key, a]));
  const opened: AlertRow[] = [];
  const resolved: AlertRow[] = [];
  const mayPush = (rule: string, urgentNow: boolean, wasUrgent: boolean) => {
    const last = db.alerts.lastPush(rule);
    return !last || now - Date.parse(last) >= REPEAT_MS || (urgentNow && !wasUrgent);
  };
  const send = (a: AlertRow) => {
    push(a);
    return db.alerts.update(a.id, { pushedAt: at })!;
  };
  for (const c of conds) {
    const cur = active.get(c.key);
    active.delete(c.key);
    if (!cur) {
      let a = db.alerts.open({ ...c, at });
      if (mayPush(c.rule, c.severity === 'urgent', false)) a = send(a);
      opened.push(a);
      continue;
    }
    const escalated = c.severity === 'urgent' && cur.severity !== 'urgent';
    if (cur.status === 'snoozed') {
      if (cur.snoozedUntil && Date.parse(cur.snoozedUntil) > now && !escalated) {
        if (cur.text !== c.text) db.alerts.update(cur.id, { text: c.text, severity: c.severity });
        continue;
      }
      let a = db.alerts.update(cur.id, { status: 'open', snoozedUntil: null, text: c.text, severity: c.severity })!;
      if (mayPush(c.rule, c.severity === 'urgent', cur.severity === 'urgent' && !escalated)) a = send(a);
      opened.push(a);
      continue;
    }
    if (cur.text !== c.text || cur.severity !== c.severity) {
      const a = db.alerts.update(cur.id, { text: c.text, severity: c.severity })!;
      if (escalated && mayPush(c.rule, true, false)) opened.push(send(a));
    }
  }
  for (const a of active.values()) resolved.push(db.alerts.update(a.id, { status: 'resolved', resolvedAt: at })!);
  return { opened, resolved };
}
