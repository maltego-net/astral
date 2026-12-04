// Каталог метрик дашборда Activity (6.5): каждая описана один раз — название, раздел, единица, разрез, SQL.
// Экран, CSV, activity_summary агентов и недельный обзор берут цифры отсюда (через daily_stats оркестратора).
//
// SQL получает именованные параметры: $from / $to — границы местного дня в UTC ISO (как все времена в БД), $day — местная
// дата (money_entries.date, tasks.due_date), $now — момент пересчёта. Возвращает строки { dim, value }; `reduce`
// схлопывает строки с одинаковым dim (медиана и p90 считаются в коде — в SQLite их нет). Разрез — 'agent=dev,status=done';
// значения разреза очищаются от `,` и `=` в SQL.
import { addDays, toInstant } from './recurrence.ts';

export type MetricSection = 'team' | 'tasks' | 'engines' | 'money' | 'browser' | 'pushes';
export type MetricUnit = 'count' | 'min' | 'tokens' | 'usd' | 'eur_cents';

export interface Metric {
  id: string;
  section: MetricSection;
  label: string;
  unit: MetricUnit;
  /** Ключи разреза по порядку; [] — одно число на день. */
  dims: readonly string[];
  /** Как складывать дни периода: sum — счётчики и суммы; avg — медианы и p90 (среднее по дням, где было что считать). */
  agg: 'sum' | 'avg';
  reduce?: 'median' | 'p90';
  /** Суммы Bob: размыты на экране, в CSV — только галочкой, activity_summary — только у Bob. */
  money?: true;
  /** Ряд по дням для каждого значения разреза (графики «по дням»); иначе — только итог периода и сумма по дням. */
  series?: true;
  sql: string;
}

/** Ход агента = вызов инструмента (как `turns` у адаптеров движков). */
export const TURN_TYPES = ['reading', 'editing', 'running'] as const;
const TURNS = `'reading', 'editing', 'running'`; // = TURN_TYPES
/** Значение разреза без `,` и `=` (иначе не разобрать). */
const clean = (expr: string, n = 60) => `replace(replace(substr(coalesce(${expr}, '?'), 1, ${n}), ',', ';'), '=', ':')`;
const minutes = (a: string, b: string) => `(julianday(${b}) - julianday(${a})) * 1440`;
const AGENT_JOBS = `jobs j JOIN tasks t ON t.id = j.task_id`;
const FINISHED = `j.finished_at >= $from AND j.finished_at < $to AND j.status IN ('done', 'failed', 'limit', 'cancelled')`;
/** Служебные задачи (чаты, бриф, консолидация памяти) — не «задачи». */
const REAL_TASK = `t.id NOT LIKE 'chat-%' AND t.id NOT LIKE 'brief-%' AND t.id NOT LIKE 'memory-%'`;

export const METRICS: readonly Metric[] = [
  // ---- агенты ----
  { id: 'jobs', section: 'team', label: 'Runs', unit: 'count', dims: ['agent', 'status'], agg: 'sum',
    sql: `SELECT 'agent=' || t.assignee || ',status=' || j.status AS dim, count(*) AS value FROM ${AGENT_JOBS} WHERE ${FINISHED} GROUP BY 1` },
  { id: 'work_min', section: 'team', label: 'Working time', unit: 'min', dims: ['agent'], agg: 'sum',
    sql: `SELECT 'agent=' || t.assignee AS dim, sum(${minutes('j.started_at', 'j.finished_at')}) AS value FROM ${AGENT_JOBS} WHERE ${FINISHED} AND j.started_at IS NOT NULL GROUP BY 1` },
  { id: 'job_median_min', section: 'team', label: 'Median run', unit: 'min', dims: ['agent'], agg: 'avg', reduce: 'median',
    sql: `SELECT 'agent=' || t.assignee AS dim, ${minutes('j.started_at', 'j.finished_at')} AS value FROM ${AGENT_JOBS} WHERE ${FINISHED} AND j.started_at IS NOT NULL` },
  { id: 'turns', section: 'team', label: 'Turns (tool uses)', unit: 'count', dims: ['agent'], agg: 'sum',
    sql: `SELECT 'agent=' || t.assignee AS dim, count(*) AS value FROM events e JOIN jobs j ON j.id = e.job_id JOIN tasks t ON t.id = j.task_id WHERE e.at >= $from AND e.at < $to AND e.type IN (${TURNS}) GROUP BY 1` },
  { id: 'tool_calls', section: 'team', label: 'Team tool calls', unit: 'count', dims: ['agent'], agg: 'sum',
    sql: `SELECT 'agent=' || agent AS dim, count(*) AS value FROM tool_calls WHERE at >= $from AND at < $to GROUP BY 1` },
  { id: 'tool_top', section: 'team', label: 'Top tools', unit: 'count', dims: ['tool'], agg: 'sum',
    sql: `SELECT 'tool=' || ${clean('tool')} AS dim, count(*) AS value FROM tool_calls WHERE at >= $from AND at < $to GROUP BY 1` },
  { id: 'tool_denied', section: 'team', label: 'Tool refusals', unit: 'count', dims: ['agent', 'reason'], agg: 'sum',
    sql: `SELECT 'agent=' || agent || ',reason=' || ${clean('reason')} AS dim, count(*) AS value FROM tool_calls WHERE at >= $from AND at < $to AND result = 'denied' GROUP BY 1` },
  { id: 'failed_reasons', section: 'team', label: 'Why runs failed', unit: 'count', dims: ['agent', 'error'], agg: 'sum',
    sql: `SELECT 'agent=' || t.assignee || ',error=' || ${clean(`CASE WHEN instr(j.error, char(10)) > 0 THEN substr(j.error, 1, instr(j.error, char(10)) - 1) ELSE j.error END`, 80)} AS dim, count(*) AS value
          FROM ${AGENT_JOBS} WHERE ${FINISHED} AND j.status = 'failed' GROUP BY 1` },
  { id: 'strong', section: 'team', label: 'Strong tasks done', unit: 'count', dims: ['agent'], agg: 'sum',
    sql: `SELECT 'agent=' || t.assignee AS dim, count(*) AS value FROM ${AGENT_JOBS} WHERE ${FINISHED} AND j.status = 'done' AND t.strong = 1 GROUP BY 1` },
  { id: 'vault_writes', section: 'team', label: 'Vault writes', unit: 'count', dims: ['agent'], agg: 'sum',
    sql: `SELECT 'agent=' || who AS dim, count(*) AS value FROM vault_audit WHERE at >= $from AND at < $to AND op NOT IN ('read', 'search', 'list') AND who NOT IN ('me', 'system', 'git') GROUP BY 1` },
  { id: 'vault_proposals', section: 'team', label: 'Vault proposals decided', unit: 'count', dims: ['agent', 'status'], agg: 'sum',
    sql: `SELECT 'agent=' || agent_id || ',status=' || status AS dim, count(*) AS value FROM vault_proposals WHERE decided_at >= $from AND decided_at < $to GROUP BY 1` },
  { id: 'memory_new', section: 'team', label: 'New memories', unit: 'count', dims: ['agent'], agg: 'sum',
    sql: `SELECT 'agent=' || scope AS dim, count(*) AS value FROM memory_items WHERE created_at >= $from AND created_at < $to GROUP BY 1` },
  { id: 'memory_used', section: 'team', label: 'Memories used in prompts', unit: 'count', dims: ['agent'], agg: 'sum',
    sql: `SELECT 'agent=' || t.assignee AS dim, count(*) AS value FROM memory_uses u JOIN jobs j ON j.id = u.job_id JOIN tasks t ON t.id = j.task_id WHERE u.at >= $from AND u.at < $to GROUP BY 1` },
  { id: 'memory_forgotten', section: 'team', label: 'Memories forgotten', unit: 'count', dims: ['agent'], agg: 'sum',
    sql: `SELECT 'agent=' || scope AS dim, count(*) AS value FROM memory_tombstones WHERE forgotten_at >= $from AND forgotten_at < $to GROUP BY 1` },
  { id: 'approvals_asked', section: 'team', label: 'Questions and approvals', unit: 'count', dims: ['agent', 'kind'], agg: 'sum',
    sql: `SELECT 'agent=' || agent || ',kind=' || kind AS dim, count(*) AS value FROM approvals WHERE created_at >= $from AND created_at < $to GROUP BY 1` },

  // ---- задачи и я ----
  { id: 'tasks_created', section: 'tasks', label: 'Tasks created', unit: 'count', dims: ['for'], agg: 'sum',
    sql: `SELECT 'for=' || CASE WHEN t.assignee = 'me' THEN 'me' ELSE 'agents' END AS dim, count(*) AS value FROM tasks t WHERE t.created_at >= $from AND t.created_at < $to AND ${REAL_TASK} GROUP BY 1` },
  { id: 'tasks_closed', section: 'tasks', label: 'Tasks closed', unit: 'count', dims: ['for'], agg: 'sum',
    sql: `SELECT 'for=me' AS dim, count(*) AS value FROM task_completions WHERE completed_at >= $from AND completed_at < $to HAVING count(*) > 0
          UNION ALL SELECT 'for=agents', count(*) FROM tasks t WHERE t.assignee != 'me' AND t.status = 'done' AND t.updated_at >= $from AND t.updated_at < $to AND ${REAL_TASK} HAVING count(*) > 0` },
  { id: 'todos_overdue', section: 'tasks', label: 'My todos overdue at end of day', unit: 'count', dims: [], agg: 'avg',
    sql: `SELECT '' AS dim, count(*) AS value FROM tasks t WHERE t.assignee = 'me' AND t.due_date IS NOT NULL AND t.due_date < date($day, '+1 day') AND t.created_at < $to
          AND t.status != 'cancelled' AND NOT EXISTS (SELECT 1 FROM task_completions c WHERE c.task_id = t.id AND c.completed_at < $to AND coalesce(c.occurrence_date, '') >= t.due_date)
          AND (t.status != 'done' OR t.completed_at >= $to) HAVING count(*) > 0` },
  { id: 'todos_moved', section: 'tasks', label: 'My todos moved later', unit: 'count', dims: [], agg: 'sum',
    sql: `SELECT '' AS dim, count(*) AS value FROM activity_log WHERE kind = 'todo_moved' AND at >= $from AND at < $to HAVING count(*) > 0` },
  { id: 'agent_task_median_min', section: 'tasks', label: 'Agent task, created → done (median)', unit: 'min', dims: [], agg: 'avg', reduce: 'median',
    sql: `SELECT '' AS dim, ${minutes('t.created_at', 't.updated_at')} AS value FROM tasks t WHERE t.assignee != 'me' AND t.status = 'done' AND t.updated_at >= $from AND t.updated_at < $to AND ${REAL_TASK}` },
  { id: 'agent_task_p90_min', section: 'tasks', label: 'Agent task, created → done (p90)', unit: 'min', dims: [], agg: 'avg', reduce: 'p90',
    sql: `SELECT '' AS dim, ${minutes('t.created_at', 't.updated_at')} AS value FROM tasks t WHERE t.assignee != 'me' AND t.status = 'done' AND t.updated_at >= $from AND t.updated_at < $to AND ${REAL_TASK}` },
  { id: 'queue_wait_min', section: 'tasks', label: 'Waiting in the queue', unit: 'min', dims: ['code'], agg: 'sum',
    // отрезок ожидания: от строки журнала до следующей по тому же запуску, старта, конца или «сейчас»; в день — только его часть
    sql: `WITH w AS (SELECT l.detail AS code, l.at AS s, coalesce(lead(l.at) OVER (PARTITION BY l.subject ORDER BY l.at, l.id), j.started_at, j.finished_at, $now) AS e
            FROM activity_log l JOIN jobs j ON j.id = l.subject WHERE l.kind = 'wait')
          SELECT 'code=' || code AS dim, sum(${minutes('max(s, $from)', 'min(e, $to)')}) AS value FROM w WHERE s < $to AND e > $from GROUP BY 1` },
  { id: 'approval_answer_median_min', section: 'tasks', label: 'My answer to approvals (median)', unit: 'min', dims: [], agg: 'avg', reduce: 'median',
    sql: `SELECT '' AS dim, ${minutes('created_at', 'answered_at')} AS value FROM approvals WHERE answered_at >= $from AND answered_at < $to` },
  { id: 'approvals_expired', section: 'tasks', label: 'Approvals expired unanswered', unit: 'count', dims: [], agg: 'sum',
    sql: `SELECT '' AS dim, count(*) AS value FROM approvals WHERE status = 'expired' AND expires_at >= $from AND expires_at < $to HAVING count(*) > 0` },

  // ---- движки ----
  { id: 'engine_jobs', section: 'engines', label: 'Runs', unit: 'count', dims: ['engine'], agg: 'sum', series: true,
    sql: `SELECT 'engine=' || j.engine AS dim, count(*) AS value FROM jobs j WHERE ${FINISHED} AND j.engine != '' GROUP BY 1` },
  { id: 'engine_turns', section: 'engines', label: 'Turns', unit: 'count', dims: ['engine'], agg: 'sum', series: true,
    sql: `SELECT 'engine=' || j.engine AS dim, count(*) AS value FROM events e JOIN jobs j ON j.id = e.job_id WHERE e.at >= $from AND e.at < $to AND e.type IN (${TURNS}) AND j.engine != '' GROUP BY 1` },
  { id: 'limit_events', section: 'engines', label: 'Limit events', unit: 'count', dims: ['engine', 'type'], agg: 'sum',
    sql: `SELECT 'engine=' || CASE WHEN e.type = 'engine_switched' THEN json_extract(e.payload, '$.from') ELSE j.engine END || ',type=' || e.type AS dim, count(*) AS value
          FROM events e JOIN jobs j ON j.id = e.job_id WHERE e.at >= $from AND e.at < $to AND e.type IN ('limit_reached', 'limit_warning', 'engine_switched') GROUP BY 1` },
  { id: 'tokens', section: 'engines', label: 'Tokens', unit: 'tokens', dims: ['engine', 'kind'], agg: 'sum',
    sql: `WITH u AS (SELECT j.engine AS engine, e.payload AS p FROM events e JOIN jobs j ON j.id = e.job_id WHERE e.at >= $from AND e.at < $to AND e.type = 'usage')
          SELECT 'engine=' || engine || ',kind=input' AS dim, sum(json_extract(p, '$.input')) AS value FROM u WHERE json_extract(p, '$.input') IS NOT NULL GROUP BY engine
          UNION ALL SELECT 'engine=' || engine || ',kind=output', sum(json_extract(p, '$.output')) FROM u WHERE json_extract(p, '$.output') IS NOT NULL GROUP BY engine
          UNION ALL SELECT 'engine=' || engine || ',kind=cache_read', sum(json_extract(p, '$.cacheRead')) FROM u WHERE json_extract(p, '$.cacheRead') IS NOT NULL GROUP BY engine` },
  { id: 'cost_usd', section: 'engines', label: 'API equivalent', unit: 'usd', dims: ['engine'], agg: 'sum',
    sql: `SELECT 'engine=' || j.engine AS dim, sum(json_extract(e.payload, '$.costUsd')) AS value FROM events e JOIN jobs j ON j.id = e.job_id
          WHERE e.at >= $from AND e.at < $to AND e.type = 'usage' AND json_extract(e.payload, '$.costUsd') IS NOT NULL GROUP BY 1` },

  // ---- деньги (Bob) ----
  { id: 'money_spent', section: 'money', label: 'Spent', unit: 'eur_cents', dims: ['category'], agg: 'sum', money: true,
    sql: `SELECT 'category=' || category AS dim, sum(amount_eur_cents) AS value FROM money_entries WHERE status = 'accepted' AND direction = 'out' AND space != 'savings' AND date = $day GROUP BY 1` },
  { id: 'money_merchant', section: 'money', label: 'Merchants', unit: 'eur_cents', dims: ['merchant'], agg: 'sum', money: true,
    sql: `SELECT 'merchant=' || ${clean(`nullif(merchant, '')`, 40)} AS dim, sum(amount_eur_cents) AS value FROM money_entries WHERE status = 'accepted' AND direction = 'out' AND space != 'savings' AND date = $day GROUP BY 1` },
  { id: 'money_drafts', section: 'money', label: 'Drafts for Acc', unit: 'count', dims: [], agg: 'sum', money: true,
    sql: `SELECT '' AS dim, count(*) AS value FROM money_entries WHERE status = 'draft' AND created_at >= $from AND created_at < $to HAVING count(*) > 0` },

  // ---- робот-браузер ----
  { id: 'browser_steps', section: 'browser', label: 'Steps', unit: 'count', dims: ['site'], agg: 'sum',
    sql: `SELECT 'site=' || coalesce(site, '-') AS dim, count(*) AS value FROM browser_steps WHERE at >= $from AND at < $to GROUP BY 1` },
  { id: 'browser_errors', section: 'browser', label: 'Errors', unit: 'count', dims: ['site'], agg: 'sum',
    sql: `SELECT 'site=' || coalesce(site, '-') AS dim, count(*) AS value FROM browser_steps WHERE at >= $from AND at < $to AND result LIKE 'error:%' GROUP BY 1` },
  { id: 'browser_denied', section: 'browser', label: 'Policy refusals', unit: 'count', dims: ['site'], agg: 'sum',
    sql: `SELECT 'site=' || coalesce(site, '-') AS dim, count(*) AS value FROM browser_steps WHERE at >= $from AND at < $to AND result LIKE 'denied%' GROUP BY 1` },
  { id: 'browser_tasks', section: 'browser', label: 'Runs with the browser', unit: 'count', dims: [], agg: 'sum',
    sql: `SELECT '' AS dim, count(DISTINCT job_id) AS value FROM browser_steps WHERE at >= $from AND at < $to HAVING count(*) > 0` },
  { id: 'browser_session_min', section: 'browser', label: 'Browser time', unit: 'min', dims: [], agg: 'sum',
    sql: `SELECT '' AS dim, sum(m) AS value FROM (SELECT ${minutes('min(at)', 'max(at)')} AS m FROM browser_steps WHERE at >= $from AND at < $to GROUP BY job_id) HAVING count(*) > 0` },
  { id: 'browser_commit', section: 'browser', label: 'Final actions', unit: 'count', dims: ['outcome'], agg: 'sum',
    sql: `SELECT 'outcome=asked' AS dim, count(*) AS value FROM approvals WHERE category = 'browser_commit' AND created_at >= $from AND created_at < $to HAVING count(*) > 0
          UNION ALL SELECT 'outcome=' || CASE status WHEN 'denied' THEN 'denied_by_me' ELSE status END, count(*) FROM approvals
            WHERE category = 'browser_commit' AND status IN ('approved', 'denied', 'expired') AND coalesce(answered_at, expires_at) >= $from AND coalesce(answered_at, expires_at) < $to GROUP BY status
          UNION ALL SELECT 'outcome=forbidden', count(*) FROM browser_steps WHERE tool = 'browser_commit' AND result LIKE 'denied%' AND at >= $from AND at < $to HAVING count(*) > 0` },
  { id: 'take_control', section: 'browser', label: 'Take control', unit: 'count', dims: [], agg: 'sum',
    sql: `SELECT '' AS dim, count(*) AS value FROM activity_log WHERE kind = 'take_control' AND at >= $from AND at < $to HAVING count(*) > 0` },

  // ---- пуши ----
  { id: 'pushes', section: 'pushes', label: 'Pushes', unit: 'count', dims: ['kind', 'result'], agg: 'sum',
    sql: `SELECT 'kind=' || subject || ',result=' || detail AS dim, count(*) AS value FROM activity_log WHERE kind = 'push' AND at >= $from AND at < $to GROUP BY 1` },
];

/** 'agent=dev,status=done' → { agent: 'dev', status: 'done' }. */
export function parseDim(dim: string): Record<string, string> {
  if (!dim) return {};
  return Object.fromEntries(dim.split(',').map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
}

export function quantile(xs: readonly number[], q: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo]! + (s[Math.min(lo + 1, s.length - 1)]! - s[lo]!) * (i - lo);
}

/** Строки SQL метрики → { dim, value } без повторов dim (reduce: сумма, медиана или p90), значения округлены. */
export function reduceRows(m: Metric, rows: readonly { dim: unknown; value: unknown }[]): { dim: string; value: number }[] {
  const by = new Map<string, number[]>();
  for (const r of rows) {
    const v = Number(r.value);
    if (!Number.isFinite(v)) continue;
    const k = String(r.dim ?? '');
    by.set(k, [...(by.get(k) ?? []), v]);
  }
  const round = (v: number) => (m.unit === 'usd' ? Math.round(v * 10_000) / 10_000 : Math.round(v * 100) / 100);
  return [...by].map(([dim, vs]) => ({ dim, value: round(m.reduce === 'median' ? quantile(vs, 0.5) : m.reduce === 'p90' ? quantile(vs, 0.9) : vs.reduce((a, b) => a + b, 0)) }));
}

/** Границы местного дня в UTC ISO: полночь существует всегда (переходы DST в Европе — ночью, не в 00:00). */
export function dayBounds(day: string, tz: string): { from: string; to: string } {
  return { from: new Date(toInstant({ date: day, time: '00:00' }, tz)).toISOString(), to: new Date(toInstant({ date: addDays(day, 1), time: '00:00' }, tz)).toISOString() };
}

/** Дни от from до to включительно. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 1_000; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------------- прогноз лимита ----------------

export interface LimitWindow {
  /** Начало окна: предыдущий сброс (или конец предыдущего окна), но не раньше конца окна минус 5 ч. */
  start: number;
  /** limit_reached. */
  end: number;
  turns: number;
}

export type LimitForecast =
  | { kind: 'not_enough_history'; windows: number }
  | { kind: 'idle'; typical: number; used: number }
  | { kind: 'eta'; at: number; typical: number; used: number; perHour: number }
  | { kind: 'past'; typical: number; used: number };

/** Окно лимита Claude Code — 5 часов. */
export const LIMIT_WINDOW_MS = 5 * 3_600_000;

/**
 * Окна лимита по истории: каждое limit_reached закрывает окно; ходы окна — ходы движка между началом и концом.
 * `limits` — моменты limit_reached и сброса (resetAt, если был); `turns` — моменты ходов движка (отсортированы).
 */
export function limitWindows(limits: readonly { at: number; resetAt: number | null }[], turns: readonly number[]): LimitWindow[] {
  const out: LimitWindow[] = [];
  let prevReset = -Infinity;
  for (const l of [...limits].sort((a, b) => a.at - b.at)) {
    if (l.at < prevReset) continue; // повтор внутри того же сна
    const start = Math.max(prevReset, l.at - LIMIT_WINDOW_MS);
    const n = turns.filter((t) => t >= start && t < l.at).length;
    if (n > 0) out.push({ start, end: l.at, turns: n });
    prevReset = l.resetAt ?? l.at;
  }
  return out;
}

/**
 * «При таком темпе упрётся в лимит ≈ 16:00» — оценка. Сколько ходов обычно укладывается в окно (медиана последних 10 окон),
 * сколько уже сделано с начала текущего окна, темп за последние 2 ч. Меньше 3 окон — данных мало.
 */
export function forecastLimit(windows: readonly LimitWindow[], turns: readonly number[], now: number, currentStart: number): LimitForecast {
  if (windows.length < 3) return { kind: 'not_enough_history', windows: windows.length };
  const typical = Math.round(quantile(windows.slice(-10).map((w) => w.turns), 0.5));
  const start = Math.max(currentStart, now - LIMIT_WINDOW_MS);
  const used = turns.filter((t) => t >= start && t <= now).length;
  if (used >= typical) return { kind: 'past', typical, used };
  const recent = turns.filter((t) => t > now - 2 * 3_600_000 && t <= now).length;
  if (!recent) return { kind: 'idle', typical, used };
  const perHour = recent / 2;
  return { kind: 'eta', at: now + ((typical - used) / perHour) * 3_600_000, typical, used, perHour };
}
