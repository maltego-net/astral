// Сроки из документов (5.6): модель даёт якорь и правило, дату считает этот код. Юридических правил здесь нет —
// только календарь: выходные, праздники региона (HOLIDAY_REGION), арифметика месяцев и перенос с нерабочего дня.
import { z } from 'zod';
import { addDays } from './recurrence.ts';
import { LocalDate } from './todo.ts';

export const DeadlineRule = z.strictObject({
  direction: z.enum(['after', 'before']),
  amount: z.number().int().min(0).max(3_650),
  unit: z.enum(['days', 'weeks', 'months', 'years']),
  /** «zum Monatsende»: конец месяца результата. */
  endOfMonth: z.boolean().optional(),
  /** Только пн–пт без праздников региона (только для days). */
  businessDays: z.boolean().optional(),
});
export type DeadlineRule = z.infer<typeof DeadlineRule>;
export const DeadlineRoll = z.enum(['forward', 'backward', 'none']);
export type DeadlineRoll = z.infer<typeof DeadlineRoll>;

const pad = (n: number) => String(n).padStart(2, '0');
const parts = (d: string) => d.split('-').map(Number) as [number, number, number];
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const weekday = (d: string) => new Date(`${d}T12:00:00Z`).getUTCDay();
const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** 03.11.2026 — как в немецких документах. */
export const deDate = (d: string) => d.split('-').reverse().join('.');
const named = (d: string) => `${deDate(d)} (${WD[weekday(d)]})`;

/** Пасхальное воскресенье (григорианский календарь, алгоритм Мееуса/Джонса/Бутчера). */
export function easterSunday(y: number): string {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${y}-${pad(month)}-${pad(day)}`;
}

/** Праздники земель Германии сверх федеральных: дата (MM-DD или смещение от Пасхи) → земли. */
const DE_STATE: { name: string; date: (y: number, easter: string) => string; states: string[] }[] = [
  { name: 'Heilige Drei Könige', date: (y) => `${y}-01-06`, states: ['BW', 'BY', 'ST'] },
  { name: 'Internationaler Frauentag', date: (y) => `${y}-03-08`, states: ['BE', 'MV'] },
  { name: 'Fronleichnam', date: (_, e) => addDays(e, 60), states: ['BW', 'BY', 'HE', 'NW', 'RP', 'SL'] },
  { name: 'Mariä Himmelfahrt', date: (y) => `${y}-08-15`, states: ['SL'] },
  { name: 'Weltkindertag', date: (y) => `${y}-09-20`, states: ['TH'] },
  { name: 'Reformationstag', date: (y) => `${y}-10-31`, states: ['BB', 'HB', 'HH', 'MV', 'NI', 'SN', 'ST', 'SH', 'TH'] },
  { name: 'Allerheiligen', date: (y) => `${y}-11-01`, states: ['BW', 'BY', 'NW', 'RP', 'SL'] },
  // среда перед 23.11
  { name: 'Buß- und Bettag', date: (y) => addDays(`${y}-11-22`, -((new Date(Date.UTC(y, 10, 22)).getUTCDay() + 4) % 7)), states: ['SN'] },
];
export const HOLIDAY_REGIONS = ['', 'DE', ...['BB', 'BE', 'BW', 'BY', 'HB', 'HE', 'HH', 'MV', 'NI', 'NW', 'RP', 'SH', 'SL', 'SN', 'ST', 'TH'].map((s) => `DE-${s}`)];

/** Праздники региона (HOLIDAY_REGION): '' — нет, DE — федеральные, DE-BY и т. д. — плюс праздники земли. Дата → название. */
export function regionHolidays(y: number, region: string): Map<string, string> {
  if (!region.startsWith('DE')) return new Map();
  const e = easterSunday(y);
  const m = new Map([
    [`${y}-01-01`, 'Neujahr'],
    [addDays(e, -2), 'Karfreitag'],
    [addDays(e, 1), 'Ostermontag'],
    [`${y}-05-01`, 'Tag der Arbeit'],
    [addDays(e, 39), 'Christi Himmelfahrt'],
    [addDays(e, 50), 'Pfingstmontag'],
    [`${y}-10-03`, 'Tag der Deutschen Einheit'],
    [`${y}-12-25`, '1. Weihnachtstag'],
    [`${y}-12-26`, '2. Weihnachtstag'],
  ]);
  const state = region.slice(3);
  for (const h of DE_STATE) if (h.states.includes(state)) m.set(h.date(y, e), h.name);
  return m;
}
/** Почему день нерабочий; null — рабочий. */
export function nonWorking(d: string, region = ''): string | null {
  const h = regionHolidays(parts(d)[0], region).get(d);
  if (h) return `${h}, a public holiday (${region})`;
  const w = weekday(d);
  return w === 0 || w === 6 ? WD[w]! : null;
}

/** ±n месяцев: тот же день, нет такого — последний день месяца (31.01 + 1 мес → 28/29.02). */
function addMonths(d: string, n: number): string {
  const [y, m, day] = parts(d);
  const t = y * 12 + (m - 1) + n;
  const ny = Math.floor(t / 12), nm = (t % 12) + 1;
  return `${ny}-${pad(nm)}-${pad(Math.min(day, daysIn(ny, nm)))}`;
}

export interface DeadlineResult {
  /** Расчётная дата (с переносом по roll). */
  date: string;
  /** Самая ранняя из правдоподобных: на неё ставится напоминание. */
  safeDate: string;
  /** Без переноса дата другая, или дата Dave расходится — показываем обе. */
  ambiguous: boolean;
  explanation: string[];
}

/** Срок от якоря по правилу; roll — что делать, если срок пришёлся на нерабочий день. daveDate — только для сверки. */
export function deadlineCalc(anchor: string, rule: DeadlineRule, roll: DeadlineRoll, daveDate?: string | null, region = ''): DeadlineResult {
  LocalDate.parse(anchor);
  const sign = rule.direction === 'after' ? 1 : -1;
  const unit = rule.amount === 1 ? rule.unit.slice(0, -1) : rule.unit;
  const explanation: string[] = [];
  let raw: string;
  if (rule.businessDays && rule.unit === 'days') {
    raw = anchor;
    for (let left = rule.amount; left > 0; ) if (!nonWorking((raw = addDays(raw, sign)), region)) left--;
    explanation.push(`${deDate(anchor)} ${sign > 0 ? '+' : '−'} ${rule.amount} business ${unit} (Mon–Fri${region ? `, without ${region} holidays` : ''}) = ${named(raw)}`);
  } else {
    const n = sign * rule.amount;
    raw = rule.unit === 'days' ? addDays(anchor, n) : rule.unit === 'weeks' ? addDays(anchor, 7 * n) : addMonths(anchor, rule.unit === 'months' ? n : 12 * n);
    explanation.push(`${deDate(anchor)} ${sign > 0 ? '+' : '−'} ${rule.amount} ${unit} = ${named(raw)}`);
    if (rule.endOfMonth) {
      const [y, m] = parts(raw);
      raw = `${y}-${pad(m)}-${pad(daysIn(y, m))}`;
      explanation.push(`end of month → ${named(raw)}`);
    }
  }
  let date = raw;
  const why = nonWorking(raw, region);
  if (!why) explanation.push('a working day → no shift');
  else if (roll === 'none') explanation.push(`${why} → not moved (the rule says no shift)`);
  else {
    const step = roll === 'forward' ? 1 : -1;
    do date = addDays(date, step);
    while (nonWorking(date, region));
    explanation.push(`${why} → moved ${roll} to ${named(date)}`);
  }
  const candidates = [date];
  if (date !== raw) candidates.push(raw);
  const dave = daveDate && LocalDate.safeParse(daveDate).success ? daveDate : null;
  if (dave && dave !== date) {
    candidates.push(dave);
    explanation.push(`Legal counted ${deDate(dave)} — check which is right`);
  }
  const safeDate = candidates.sort()[0]!;
  if (safeDate !== date) explanation.push(`reminder on the earlier date: ${deDate(safeDate)}`);
  return { date, safeDate, ambiguous: candidates.length > 1, explanation };
}
