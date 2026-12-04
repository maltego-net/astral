// Повторы (5.2): подмножество RRULE (RFC 5545) и следующее вхождение — в календаре USER_TZ, а не в миллисекундах:
// ежедневное 08:00 остаётся 08:00 после перехода на зимнее/летнее время. Часовые пояса — через Intl (без библиотек):
// Temporal в Node 24 без флагов нет, а нужна только пара функций.

export interface Local {
  /** `YYYY-MM-DD` в USER_TZ. */
  date: string;
  /** `HH:MM`; null — «весь день». */
  time: string | null;
}

export type Freq = 'MINUTELY' | 'HOURLY' | 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
export type Weekday = (typeof WD)[number];
export interface Rule {
  freq: Freq;
  interval: number;
  /** n — порядковый в месяце (1MO, -1FR), только для MONTHLY. */
  byday: { n: number | null; wd: Weekday }[];
  bymonthday: number[];
  until: string | null;
  count: number | null;
}

const fail = (m: string): never => {
  throw new Error(`repeat: ${m}`);
};

/** Разбор поддерживаемого подмножества; всё остальное — понятная ошибка, а не тихое игнорирование. */
export function parseRule(s: string): Rule {
  const r: Rule = { freq: 'DAILY', interval: 1, byday: [], bymonthday: [], until: null, count: null };
  let freq: string | null = null;
  for (const part of s.trim().replace(/^RRULE:/i, '').split(';').filter(Boolean)) {
    const [k, v = ''] = part.split('=') as [string, string?];
    switch (k.toUpperCase()) {
      case 'FREQ':
        freq = v.toUpperCase();
        if (!['MINUTELY', 'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) fail(`unsupported FREQ ${v}`);
        break;
      case 'INTERVAL':
        r.interval = Number(v);
        if (!Number.isInteger(r.interval) || r.interval < 1 || r.interval > 1000) fail('INTERVAL must be 1..1000');
        break;
      case 'BYDAY':
        r.byday = v.split(',').map((x) => {
          const m = /^([+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)$/i.exec(x.trim());
          if (!m) fail(`bad BYDAY ${x}`);
          return { n: m![1] ? Number(m![1]) : null, wd: m![2]!.toUpperCase() as Weekday };
        });
        break;
      case 'BYMONTHDAY':
        r.bymonthday = v.split(',').map((x) => {
          const n = Number(x);
          if (!Number.isInteger(n) || n === 0 || n < -31 || n > 31) fail(`bad BYMONTHDAY ${x}`);
          return n;
        });
        break;
      case 'UNTIL': {
        const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(v);
        if (!m) fail(`bad UNTIL ${v}`);
        r.until = `${m![1]}-${m![2]}-${m![3]}`;
        break;
      }
      case 'COUNT':
        r.count = Number(v);
        if (!Number.isInteger(r.count) || r.count < 1) fail('COUNT must be ≥ 1');
        break;
      default:
        fail(`unsupported part ${k}`);
    }
  }
  if (!freq) fail('FREQ is required');
  r.freq = freq as Freq;
  if ((r.freq === 'MINUTELY' || r.freq === 'HOURLY') && (r.byday.length || r.bymonthday.length)) fail('BYDAY/BYMONTHDAY need DAILY or longer');
  if (r.freq === 'MINUTELY' && r.interval < 15) fail('MINUTELY needs INTERVAL ≥ 15');
  if (r.byday.some((d) => d.n !== null) && r.freq !== 'MONTHLY') fail('ordinal BYDAY (1MO) only with MONTHLY');
  if (r.bymonthday.length && r.freq !== 'MONTHLY') fail('BYMONTHDAY only with MONTHLY');
  if (r.byday.length && !['WEEKLY', 'MONTHLY', 'DAILY'].includes(r.freq)) fail('BYDAY needs WEEKLY or MONTHLY');
  return r;
}

/** Повтор для задач: часовые и минутные — только у отдельных напоминаний. */
export const isSubDaily = (rule: string) => /FREQ=(HOURLY|MINUTELY)/i.test(rule);

// ---------------- часовые пояса через Intl ----------------

const fmts = new Map<string, Intl.DateTimeFormat>();
function parts(ms: number, tz: string) {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    fmts.set(tz, f);
  }
  const o: Record<string, number> = {};
  for (const p of f.formatToParts(ms)) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}
/** Смещение пояса в момент ms, мс (Берлин летом — +2 ч). */
const offset = (ms: number, tz: string) => {
  const p = parts(ms, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
};
const pad = (n: number) => String(n).padStart(2, '0');

/** Момент → местные дата и время. */
export function toLocal(ms: number, tz: string): { date: string; time: string } {
  const p = parts(ms, tz);
  return { date: `${p.year}-${pad(p.month)}-${pad(p.day)}`, time: `${pad(p.hour)}:${pad(p.minute)}` };
}

/**
 * Местные дата и время → момент. Несуществующее время (02:30 в ночь перехода на летнее) — сдвиг вперёд на величину
 * перехода (03:30); неоднозначное (02:30 при переходе на зимнее) — первое из двух. «Весь день» — 23:59.
 */
export function toInstant(l: Local, tz: string): number {
  const [y, mo, d] = l.date.split('-').map(Number) as [number, number, number];
  const [h, mi] = (l.time ?? '23:59').split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offs = [...new Set([offset(guess - 86_400_000, tz), offset(guess + 86_400_000, tz)])];
  const want = `${l.date} ${pad(h)}:${pad(mi)}`;
  const ok = offs.map((o) => guess - o).filter((c) => {
    const x = toLocal(c, tz);
    return `${x.date} ${x.time}` === want;
  });
  if (ok.length) return Math.min(...ok);
  return guess - Math.min(...offs); // в «дыре»: по смещению до перехода → время уезжает вперёд
}

// ---------------- календарная арифметика (даты без времени) ----------------

const dayNum = (date: string) => {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d) / 86_400_000;
};
const fromDayNum = (n: number) => {
  const t = new Date(n * 86_400_000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
};
export const addDays = (date: string, n: number) => fromDayNum(dayNum(date) + n);
const weekday = (date: string) => new Date(dayNum(date) * 86_400_000).getUTCDay();
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m: 1..12
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/** Дни месяца по правилу (по возрастанию). 31-е в коротком месяце — последний день (как 29.02 → 28.02 у YEARLY). */
function monthDays(r: Rule, y: number, m: number, startDay: number): number[] {
  const n = daysIn(y, m);
  const out = new Set<number>();
  if (r.byday.length) {
    for (const { n: ord, wd } of r.byday) {
      const want = WD.indexOf(wd);
      const all: number[] = [];
      for (let d = 1; d <= n; d++) if (weekday(ymd(y, m, d)) === want) all.push(d);
      if (ord === null) all.forEach((d) => out.add(d));
      else {
        const pick = ord > 0 ? all[ord - 1] : all[all.length + ord];
        if (pick) out.add(pick);
      }
    }
  } else if (r.bymonthday.length) {
    for (const d of r.bymonthday) out.add(d > 0 ? Math.min(d, n) : Math.max(1, n + 1 + d));
  } else out.add(Math.min(startDay, n));
  return [...out].sort((a, b) => a - b);
}

/** Кандидаты-даты по порядку, начиная с периода, где лежит `start`. */
function* dates(r: Rule, start: string): Generator<string> {
  const [sy, sm, sd] = start.split('-').map(Number) as [number, number, number];
  if (r.freq === 'DAILY') {
    for (let k = 0; ; k++) {
      const d = addDays(start, k * r.interval);
      if (!r.byday.length || r.byday.some((b) => WD.indexOf(b.wd) === weekday(d))) yield d;
    }
  }
  if (r.freq === 'WEEKLY') {
    const days = (r.byday.length ? r.byday.map((b) => WD.indexOf(b.wd)) : [weekday(start)]).map((w) => (w + 6) % 7).sort((a, b) => a - b); // пн=0
    const monday = addDays(start, -((weekday(start) + 6) % 7));
    for (let k = 0; ; k++) for (const w of days) yield addDays(monday, k * 7 * r.interval + w);
  }
  if (r.freq === 'MONTHLY') {
    for (let k = 0; ; k++) {
      const t = sm - 1 + k * r.interval;
      const y = sy + Math.floor(t / 12), m = (t % 12) + 1;
      for (const d of monthDays(r, y, m, sd)) yield ymd(y, m, d);
    }
  }
  if (r.freq === 'YEARLY') {
    for (let k = 0; ; k++) {
      const y = sy + k * r.interval;
      yield ymd(y, sm, Math.min(sd, daysIn(y, sm)));
    }
  }
}

/**
 * Следующее вхождение строго после момента `after`: дата и время в `tz`. null — правило закончилось (UNTIL).
 * COUNT считает вызывающий по истории выполнений (задача «перекатывается», исходный старт не хранится).
 * Пропущенные вхождения не копятся: возвращается ближайшее будущее.
 */
export function nextOccurrence(rule: string | Rule, start: Local, after: number, tz: string): Local | null {
  const r = typeof rule === 'string' ? parseRule(rule) : rule;
  if (r.freq === 'HOURLY' || r.freq === 'MINUTELY') {
    const step = r.interval * (r.freq === 'HOURLY' ? 3_600_000 : 60_000);
    const t0 = toInstant({ date: start.date, time: start.time ?? '00:00' }, tz);
    const t = t0 + Math.max(1, Math.floor((after - t0) / step) + 1) * step;
    const l = toLocal(t, tz);
    return r.until && l.date > r.until ? null : l;
  }
  let guard = 0;
  for (const d of dates(r, start.date)) {
    if (++guard > 20_000) return null;
    if (d < start.date) continue;
    if (r.until && d > r.until) return null;
    const l = { date: d, time: start.time };
    if (toInstant(l, tz) > after) return l;
  }
  return null;
}

/** Даты вхождений в [from, to] (местные, включительно) с учётом UNTIL и COUNT от начала — для моих событий 5.3. */
export function occurrenceDates(rule: string | Rule, start: string, from: string, to: string): string[] {
  const r = typeof rule === 'string' ? parseRule(rule) : rule;
  if (r.freq === 'HOURLY' || r.freq === 'MINUTELY') fail('events repeat daily or less often');
  const out: string[] = [];
  let n = 0;
  let guard = 0;
  for (const d of dates(r, start)) {
    if (++guard > 50_000 || d > to || (r.until && d > r.until)) break;
    if (d < start) continue;
    if (r.count && ++n > r.count) break;
    if (d >= from) out.push(d);
  }
  return out;
}

/** «every 2 weeks on Mon, Wed» — человеческий текст повтора для чипа (английский UI). */
export function describeRule(rule: string): string {
  const r = parseRule(rule);
  const unit = { MINUTELY: 'minute', HOURLY: 'hour', DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month', YEARLY: 'year' }[r.freq];
  const every = r.interval === 1 ? `Every ${unit}` : `Every ${r.interval} ${unit}s`;
  const name = (w: Weekday) => w[0] + w[1]!.toLowerCase();
  const ord = (n: number) => (n === -1 ? 'last' : `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`);
  let s = every;
  if (r.freq === 'WEEKLY' && r.byday.length === 5 && !r.byday.some((d) => d.wd === 'SA' || d.wd === 'SU')) s = r.interval === 1 ? 'Weekdays' : `${every} on weekdays`;
  else if (r.byday.length) s += ` on ${r.byday.map((d) => (d.n ? `${ord(d.n)} ${name(d.wd)}` : name(d.wd))).join(', ')}`;
  if (r.bymonthday.length) s += ` on ${r.bymonthday.map((d) => (d === -1 ? 'the last day' : `the ${ord(d)}`)).join(', ')}`;
  if (r.count) s += `, ${r.count} times`;
  if (r.until) s += `, until ${r.until}`;
  return s;
}
