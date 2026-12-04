// Сборщики брифа (5.5): каждый — отдельная функция с таймаутом 5 с; падение одного не ломает бриф (в карточке —
// «Weather unavailable»). Погода — Open-Meteo без ключа, координаты округлены до 2 знаков, кэш 30 мин.
import { addDays, freeSlots, toInstant, toLocal, type CalRange, type TodayView } from '@kityz/core';
import type { Db } from '../db.ts';
import type { MorningData, Overnight, Schedule, Section, SystemState, Todos, Visibility, Weather, WeeklyData } from './text.ts';

export interface Location {
  name: string;
  lat: number;
  lon: number;
}
/** Сроки из других шагов (документы 5.6, деньги 5.7). todoId — срок уже есть среди моих todo: строка todo не дублируется. */
export interface DeadlineSource {
  name: string;
  deadlines(from: string, to: string): { title: string; date: string; priority: string; todoId?: string | null }[];
}

export interface CollectDeps {
  db: Db;
  tz: () => string;
  now?: () => number;
  todos: () => TodayView;
  calendar: (from: string, to: string) => CalRange;
  visibility: (sourceId: string) => Visibility;
  engines: () => { engine: string; state: string; resetAt: string | null }[];
  calendarSources: () => { name: string; enabled: boolean; lastError: string | null }[];
  agentName: (id: string) => string;
  /** null — город не выбран: погоды нет (6.6 — без города по умолчанию). */
  location: () => Location | null;
  fetch?: typeof fetch;
  deadlineSources?: DeadlineSource[];
  /** Acc (5.7): строка недели (рендерит код) и короткая фраза без сумм для модели. */
  money?: (date: string) => { line: string; digest: string } | null;
  /** Число заметок в Inbox vault (недельный обзор); null — vault не подключён. */
  inboxCount?: () => number | null;
  /** Строка памяти за неделю (6.4): «Memory: +12 new, 3 merged, …». */
  memoryLine?: (since: string) => string | null;
  /** 6.5: «Activity: …» из каталога метрик за неделю (местные даты). */
  activityLine?: (from: string, to: string) => string | null;
  timeoutMs?: number;
}

const WMO: [number[], string][] = [
  [[0], 'clear'], [[1, 2], 'partly cloudy'], [[3], 'cloudy'], [[45, 48], 'fog'], [[51, 53, 55, 56, 57], 'drizzle'],
  [[61, 63, 65, 66, 67, 80, 81, 82], 'rain'], [[71, 73, 75, 77, 85, 86], 'snow'], [[95, 96, 99], 'thunderstorm'],
];
export const weatherWord = (code: number) => WMO.find(([c]) => c.includes(code))?.[1] ?? 'mixed';

export interface OpenMeteo {
  hourly: { time: string[]; precipitation_probability: (number | null)[]; wind_speed_10m: (number | null)[] };
  daily: { time: string[]; weather_code: number[]; temperature_2m_max: number[]; temperature_2m_min: number[]; apparent_temperature_max: number[]; apparent_temperature_min: number[]; sunrise: string[]; sunset: string[] };
}

export const weatherUrl = (l: Location, tz: string) =>
  `https://api.open-meteo.com/v1/forecast?latitude=${l.lat.toFixed(2)}&longitude=${l.lon.toFixed(2)}&timezone=${encodeURIComponent(tz)}&forecast_days=2` +
  '&daily=weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,sunrise,sunset&hourly=precipitation_probability,wind_speed_10m';

/** Ответ Open-Meteo → погода дня: окна дождя с вероятностью ≥ 50 %, ветер ≥ 40 км/ч, завтра — одной строкой. */
export function parseWeather(j: OpenMeteo, date: string, place: string): Weather {
  const i = j.daily.time.indexOf(date);
  if (i < 0) throw new Error('no forecast for this date');
  const hours = j.hourly.time.map((t, k) => ({ t, p: j.hourly.precipitation_probability[k] ?? 0, w: j.hourly.wind_speed_10m[k] ?? 0 })).filter((h) => h.t.startsWith(date));
  const rain: string[] = [];
  let start: string | null = null;
  hours.forEach((h, k) => {
    if (h.p >= 50 && start === null) start = h.t.slice(11, 16);
    const nextWet = (hours[k + 1]?.p ?? 0) >= 50;
    if (start !== null && (!nextWet || k === hours.length - 1)) {
      const end = Number(h.t.slice(11, 13)) + 1;
      rain.push(`${start}–${String(end).padStart(2, '0')}:00`);
      start = null;
    }
  });
  const wind = Math.max(0, ...hours.map((h) => h.w));
  const day = (k: number) => ({ min: j.daily.temperature_2m_min[k]!, max: j.daily.temperature_2m_max[k]!, word: weatherWord(j.daily.weather_code[k]!) });
  return {
    place,
    today: { ...day(i), feelsMin: j.daily.apparent_temperature_min[i]!, feelsMax: j.daily.apparent_temperature_max[i]!, rain, wind: wind >= 40 ? wind : null, sunrise: j.daily.sunrise[i]!.slice(11, 16), sunset: j.daily.sunset[i]!.slice(11, 16) },
    tomorrow: j.daily.time[i + 1] ? day(i + 1) : null,
  };
}

export function collector(d: CollectDeps) {
  const now = () => (d.now ?? Date.now)();
  const http = d.fetch ?? fetch;
  const timeout = d.timeoutMs ?? 5_000;
  const cache = new Map<string, { at: number; w: Weather }>();

  /** Таймаут и ошибка → { ok: false } с причиной; остальные сборщики не ждут. */
  async function run<T>(f: () => T | Promise<T>): Promise<Section<T>> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const data = await Promise.race([Promise.resolve().then(f), new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error('timed out')), timeout)))]);
      return { ok: true, data };
    } catch (e) {
      return { ok: false, reason: (e as Error).message.slice(0, 200) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function weather(date: string): Promise<Weather> {
    const l = d.location();
    if (!l) throw new Error('no city set — Brief → Weather');
    const key = `${l.lat.toFixed(2)},${l.lon.toFixed(2)},${date}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < 30 * 60_000) return hit.w;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await http(weatherUrl(l, d.tz()), { signal: ctl.signal });
      if (!r.ok) throw new Error(`Open-Meteo answered ${r.status}`);
      const w = parseWeather((await r.json()) as OpenMeteo, date, l.name);
      cache.set(key, { at: now(), w });
      return w;
    } finally {
      clearTimeout(t);
    }
  }

  function schedule(date: string): Schedule {
    const r = d.calendar(date, date);
    const events = r.items
      .filter((i) => i.kind === 'event')
      .map((i) => ({ title: i.title, start: i.startTime, end: i.endTime, allDay: i.allDay, sourceKind: i.sourceKind, visibility: d.visibility(i.source), location: i.location, description: i.description }));
    return { events, free: freeSlots(r.items, date, r.workHours, 60, r.tz) };
  }

  function todos(): Todos {
    const v = d.todos();
    const row = (t: TodayView['overdue'][number]) => ({ id: t.id, title: t.title, date: t.due?.date ?? null, time: t.due?.time ?? null, priority: t.priority });
    const all = [...v.overdue, ...v.todayItems];
    return { overdue: v.overdue.map(row), today: v.todayItems.map(row), urgent: all.filter((t) => t.priority === 'urgent').length };
  }

  function reminders() {
    return d.todos().reminders.map((r) => ({ text: r.text, time: toLocal(Date.parse(r.dueAt), d.tz()).time }));
  }

  function deadlines(date: string) {
    const last = addDays(date, 7);
    const v = d.todos();
    const raw = (d.deadlineSources ?? []).flatMap((s) => s.deadlines(date, last).map((x) => ({ ...x, source: s.name })));
    const linked = new Set(raw.map((x) => x.todoId).filter(Boolean));
    const other = raw.map(({ todoId: _, ...x }) => x);
    const mine = [...v.overdue, ...v.todayItems, ...v.tomorrow, ...v.upcoming]
      .filter((t) => (t.priority === 'high' || t.priority === 'urgent') && t.due && t.due.date <= last && !linked.has(t.id))
      .map((t) => ({ title: t.title, date: t.due!.date, priority: t.priority, source: 'todo' }));
    return [...mine, ...other].sort((a, b) => a.date.localeCompare(b.date));
  }

  /** С 20:00 вчера. */
  function overnight(date: string): Overnight {
    const since = new Date(toInstant({ date: addDays(date, -1), time: '20:00' }, d.tz())).toISOString();
    const jobs = d.db.finishedJobs(since, new Date(now()).toISOString());
    const name = d.agentName;
    return {
      done: jobs.filter((j) => j.status === 'done').map((j) => ({ agent: name(j.agent), title: j.title, jobId: j.id })),
      failed: jobs.filter((j) => j.status === 'failed').map((j) => ({ agent: name(j.agent), title: j.title, jobId: j.id })),
      strong: jobs.filter((j) => j.status === 'done' && j.strong).map((j) => ({ agent: name(j.agent), title: j.title })),
      approvals: d.db.approvals.list('pending').map((a) => ({ id: a.id, agent: name(a.agent), text: a.text })),
      findings: d.db.findingsSince(since).flatMap((r) => r.findings.filter((f) => f.severity === 'high' || f.severity === 'critical').map((f) => ({ agent: name(r.agent), severity: f.severity, title: f.title, taskId: f.taskId ?? null }))),
      vaultConflicts: d.db.vault.syncEntries(50).filter((e) => e.kind === 'conflict' && e.at >= since).map((e) => e.text),
    };
  }

  function system(): SystemState {
    const m = d.db.machines.list();
    return {
      engines: d.engines().map((e) => ({ engine: e.engine, state: e.state, resetAt: e.resetAt })),
      runnersOnline: m.filter((x) => x.online).map((x) => x.name),
      runnersOffline: m.filter((x) => !x.online).map((x) => x.name),
      calendarErrors: d.calendarSources().filter((s) => s.enabled && s.lastError).map((s) => ({ name: s.name, error: s.lastError! })),
    };
  }

  return {
    async morning(date: string): Promise<MorningData> {
      const [w, s, t, r, dl, o, sys] = await Promise.all([run(() => weather(date)), run(() => schedule(date)), run(todos), run(reminders), run(() => deadlines(date)), run(() => overnight(date)), run(system)]);
      let money: MorningData['money'] = null;
      try {
        money = d.money?.(date) ?? null;
      } catch {}
      return { kind: 'morning', date, weather: w, schedule: s, todos: t, reminders: r, deadlines: dl, overnight: o, system: sys, money };
    },

    /** Неделя пн–вс, в которую входит `date` (воскресенье обзора). */
    weekly(date: string, week: string): WeeklyData {
      const dow = new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
      const from = addDays(date, 1 - dow);
      const to = addDays(from, 6);
      const tz = d.tz();
      const a = new Date(toInstant({ date: from, time: '00:00' }, tz)).toISOString();
      const b = new Date(toInstant({ date: addDays(to, 1), time: '00:00' }, tz)).toISOString();
      const done = d.db.todos.completedSince(a).filter((c) => c.doneAt < b);
      const v = d.todos();
      const cal = d.calendar(from, to).items.filter((i) => i.kind === 'event');
      const jobs = d.db.finishedJobs(a, b);
      const next = d.calendar(addDays(to, 1), addDays(to, 7)).items.filter((i) => i.kind === 'event');
      const nextDl = deadlines(addDays(to, 1)).filter((x) => x.date > to).slice(0, 3).map((x) => x.title);
      return {
        kind: 'weekly',
        date,
        week,
        from,
        to,
        todosDone: done.length,
        carried: done.filter((c) => c.occurrenceDate && c.occurrenceDate < c.doneAt.slice(0, 10) && c.occurrenceDate < from).length,
        overdue: v.overdue.length,
        lectures: cal.filter((i) => i.sourceKind === 'uni').length,
        meetings: cal.filter((i) => i.sourceKind !== 'uni').length,
        agents: { done: jobs.filter((j) => j.status === 'done').length, strong: [...new Set(jobs.filter((j) => j.strong && j.status === 'done').map((j) => d.agentName(j.agent)))], failed: jobs.filter((j) => j.status === 'failed').length },
        approvals: d.db.approvals.list().filter((x) => x.createdAt >= a && x.createdAt < b).length,
        inbox: d.inboxCount?.() ?? null,
        memory: d.memoryLine?.(a) ?? null,
        activity: d.activityLine?.(from, to) ?? null,
        next: { events: next.length, deadlines: nextDl },
      };
    },
  };
}
export type Collector = ReturnType<typeof collector>;
