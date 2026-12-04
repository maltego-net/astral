// Быстрый ввод (5.2): «Miete überweisen jeden 1. um 9 #money !high напомни за день» → заголовок, срок, повтор, список,
// приоритет, напоминания и куски строки (spans) для чипов. Разбор на сервере — chrono-node не попадает в бандл веба.
// Наши токены (приоритет, список, повтор, напоминание, dd.mm) вырезаются до chrono, иначе «1.» он примет за дату.
// Режим event (5.3): конец события — диапазоны «пт 15–16», «Do 10:30-11:15», «12.11–15.11»; «напомни …» не делает отдельное напоминание.
import * as chrono from 'chrono-node';
import { addDays, describeRule, isSubDaily, nextOccurrence, toLocal, type Local } from '@kityz/core';

export type Priority = 'low' | 'normal' | 'high' | 'urgent';
export type SpanKind = 'date' | 'priority' | 'list' | 'repeat' | 'reminder' | 'repeatFrom';
export interface Span { start: number; end: number; kind: SpanKind; text: string }
export type ParsedReminder = { offsetMin: number } | { at: Local };
export interface Parsed {
  /** reminder — отдельное напоминание без задачи («напомни выпить воды каждые 2 часа»). */
  kind: 'task' | 'reminder';
  title: string;
  due: Local | null;
  /** Конец (режим event): время диапазона или последний день «12.11–15.11»; null — длительность по умолчанию. */
  end: Local | null;
  repeat: string | null;
  repeatText: string | null;
  repeatFrom: 'schedule' | 'completion';
  list: string | null;
  priority: Priority;
  reminders: ParsedReminder[];
  spans: Span[];
  warnings: string[];
}

const NUM: Record<string, number> = { a: 1, an: 1, one: 1, два: 2, две: 2, три: 3, zwei: 2, drei: 3, two: 2, three: 3 };
const num = (s: string | undefined, dflt = 1) => (s ? (Number(s) || NUM[s.toLowerCase()] || dflt) : dflt);
const DAYS: [RegExp, string][] = [
  [/^(mon|monday|mondays|понедельник[а-яё]*|пн|montag\w*|mo)$/i, 'MO'],
  [/^(tue|tues|tuesday|tuesdays|вторник[а-яё]*|вт|dienstag\w*|di)$/i, 'TU'],
  [/^(wed|wednesday|wednesdays|сред[уаы]|ср|mittwoch\w*|mi)$/i, 'WE'],
  [/^(thu|thur|thursday|thursdays|четверг[а-яё]*|чт|donnerstag\w*|do)$/i, 'TH'],
  [/^(fri|friday|fridays|пятниц[уаы]|пт|freitag\w*|fr)$/i, 'FR'],
  [/^(sat|saturday|saturdays|суббот[уаы]|сб|samstag\w*|sa)$/i, 'SA'],
  [/^(sun|sunday|sundays|воскресенье|вс|sonntag\w*|so)$/i, 'SU'],
];
const wd = (w: string) => DAYS.find(([re]) => re.test(w))?.[1] ?? null;
const DAY_WORD = String.raw`(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*|понедельник[а-яё]*|вторник[а-яё]*|сред[уаы]|четверг[а-яё]*|пятниц[уаы]|суббот[уаы]|воскресенье|(?:mon|diens|donners|frei|sams|sonn)tag\w*|mittwoch\w*`;
const UNIT_MIN: [RegExp, number][] = [
  [/^(m|min|mins|minutes?|мин|минут[уы]?|minuten?)$/i, 1],
  [/^(h|hr|hrs|hours?|час|часа|часов|stunden?|std)$/i, 60],
  [/^(d|days?|день|дня|дней|сутки|tag|tage|tagen)$/i, 1440],
  [/^(w|weeks?|неделю|недели|недель|wochen?)$/i, 10080],
];
const unitMin = (u: string) => UNIT_MIN.find(([re]) => re.test(u))?.[1] ?? null;

interface Hit { start: number; end: number; kind: SpanKind }

/** Разбор строки. `now` — сейчас, `tz` — USER_TZ, `ignore` — начала spans, которые я отклонил тапом по чипу. */
export function quickAdd(text: string, now: number, tz: string, ignore: number[] = [], mode: 'todo' | 'event' = 'todo'): Parsed {
  const out: Parsed = { kind: 'task', title: '', due: null, end: null, repeat: null, repeatText: null, repeatFrom: 'schedule', list: null, priority: 'normal', reminders: [], spans: [], warnings: [] };
  const hits: Hit[] = [];
  const taken: [number, number][] = [];
  const free = (s: number, e: number) => !taken.some(([a, b]) => s < b && e > a);
  const scan = (re: RegExp, kind: SpanKind, apply: (m: RegExpExecArray) => boolean | void) => {
    for (const m of text.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'))) {
      const lead = m[0].length - m[0].trimStart().length;
      const start = m.index! + lead, end = m.index! + m[0].trimEnd().length;
      if (!free(start, end) || ignore.includes(start)) continue;
      // засчитываем, только если разбор удался — иначе кусок свободен для следующих шаблонов
      if (apply(m as unknown as RegExpExecArray) === false) continue;
      hits.push({ start, end, kind });
      taken.push([start, end]);
    }
  };

  // приоритет
  scan(/(?:^|\s)(!urgent|!high|!low|!!!|!!|!)(?=\s|$)/i, 'priority', (m) => {
    const t = m[1]!.toLowerCase();
    out.priority = t === '!urgent' || t === '!!!' ? 'urgent' : t === '!high' || t === '!!' ? 'high' : t === '!low' ? 'low' : 'high';
  });
  // список
  scan(/(?:^|\s)#([\p{L}0-9-]{1,24})(?=\s|$)/u, 'list', (m) => {
    const l = m[1]!.toLowerCase();
    if (/^[a-z0-9-]{1,24}$/.test(l)) out.list = l;
    else out.warnings.push(`List names use latin letters: #${m[1]}`);
  });
  // повтор от выполнения
  scan(/(?:^|\s)(after (?:it'?s )?done|after completion|после выполнения|nach (?:dem )?erledigen|nach erledigung)(?=\s|$)/i, 'repeatFrom', () => {
    out.repeatFrom = 'completion';
  });
  // напоминание за N до срока
  scan(
    /(?:^|\s)(?:remind(?: me)?|напомни(?:ть)?|erinnere(?: mich)?)\s+(?:за\s+)?(\d+|an?|one|two|three|два|две|три|zwei|drei)?\s*([a-zа-яäöü]+)\s*(?:before|ahead|earlier|vorher|davor|до срока|заранее)?(?=\s|$)/i,
    'reminder',
    (m) => {
      const u = unitMin(m[2]!);
      if (u === null) return false;
      out.reminders.push({ offsetMin: num(m[1]) * u });
    },
  );
  // напоминание в HH:MM (дата — срок задачи или ближайшее такое время)
  scan(/(?:^|\s)(?:remind(?: me)?|напомни(?:ть)?|erinnere(?: mich)?)\s+(?:at|в|um)?\s*(\d{1,2})(?::(\d{2}))?(?:\s*uhr)?(?=\s|$)/i, 'reminder', (m) => {
    out.reminders.push({ at: { date: '', time: `${m[1]!.padStart(2, '0')}:${m[2] ?? '00'}` } });
  });

  // повторы → RRULE
  const rep = (rule: string) => () => {
    out.repeat = rule;
  };
  scan(/(?:^|\s)(?:every\s?weekday|weekdays|по будням|werktags|an werktagen)(?=\s|$)/i, 'repeat', rep('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'));
  scan(/(?:^|\s)(?:every|каждые|каждый|каждую|alle)\s+(\d+|two|three|два|две|три|zwei|drei)\s+([a-zа-яäöü]+)(?=\s|$)/i, 'repeat', (m) => {
    const n = num(m[1]), u = m[2]!.toLowerCase();
    const freq = /^(min|minutes?|минут[а-яё]*|minuten?)$/.test(u) ? 'MINUTELY' : /^(hours?|час[а-яё]*|stunden?)$/.test(u) ? 'HOURLY' : /^(days?|дн[а-яё]*|дня|tage?n?)$/.test(u) ? 'DAILY' : /^(weeks?|недел[а-яё]*|wochen?)$/.test(u) ? 'WEEKLY' : /^(months?|месяц[а-яё]*|monate?n?)$/.test(u) ? 'MONTHLY' : /^(years?|год[а-яё]*|лет|jahre?n?)$/.test(u) ? 'YEARLY' : null;
    if (!freq) return false;
    if (freq === 'MINUTELY' && n < 15) out.warnings.push('Repeats every 15 minutes at most');
    out.repeat = `FREQ=${freq}${n > 1 ? `;INTERVAL=${freq === 'MINUTELY' ? Math.max(15, n) : n}` : ''}`;
  });
  scan(new RegExp(String.raw`(?:^|\s)(?:every|каждый|каждую|каждое|jeden|jede|jedes)\s+((?:${DAY_WORD})(?:\s*(?:,|and|и|und)\s*(?:${DAY_WORD}))*)(?=\s|$)`, 'iu'), 'repeat', (m) => {
    const days = m[1]!.split(/\s*(?:,|and|и|und)\s*/i).map(wd).filter(Boolean);
    if (!days.length) return false;
    out.repeat = `FREQ=WEEKLY;BYDAY=${days.join(',')}`;
  });
  scan(/(?:^|\s)(?:every month on (?:the )?(\d{1,2})(?:st|nd|rd|th)?|каждое (\d{1,2})(?:-?е|-го)?(?: число)?|jeden (\d{1,2})\.(?: des monats)?)(?=\s|$)/i, 'repeat', (m) => {
    out.repeat = `FREQ=MONTHLY;BYMONTHDAY=${Number(m[1] ?? m[2] ?? m[3])}`;
  });
  scan(/(?:^|\s)(?:every month on the last day|в последний день месяца|am monatsende)(?=\s|$)/i, 'repeat', rep('FREQ=MONTHLY;BYMONTHDAY=-1'));
  scan(/(?:^|\s)(?:every day|daily|каждый день|ежедневно|jeden tag|täglich)(?=\s|$)/i, 'repeat', rep('FREQ=DAILY'));
  scan(/(?:^|\s)(?:every week|weekly|каждую неделю|еженедельно|jede woche|wöchentlich)(?=\s|$)/i, 'repeat', rep('FREQ=WEEKLY'));
  scan(/(?:^|\s)(?:every month|monthly|каждый месяц|ежемесячно|jeden monat|monatlich)(?=\s|$)/i, 'repeat', rep('FREQ=MONTHLY'));
  scan(/(?:^|\s)(?:every year|yearly|annually|каждый год|ежегодно|jedes jahr|jährlich)(?=\s|$)/i, 'repeat', rep('FREQ=YEARLY'));

  // явная дата dd.mm(.yyyy) — chrono по-русски её не берёт; диапазон дат «12.11–15.11» (chrono принял бы за время)
  let explicit: string | null = null;
  let explicitEnd: string | null = null;
  const today = toLocal(now, tz);
  const dmy = (ds: string, ms: string, ys: string | undefined, after = today.date): string | null => {
    const d = Number(ds), mo = Number(ms);
    if (d < 1 || d > 31 || mo < 1 || mo > 12) return null;
    let y = ys ? Number(ys.length === 2 ? `20${ys}` : ys) : Number(after.slice(0, 4));
    let iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (!ys && iso < after) iso = `${++y}${iso.slice(4)}`; // 05.01 в октябре — следующий январь
    return iso;
  };
  scan(/(?:^|\s)(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?\.?\s*(?:-|–|—|bis|до|to)\s*(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?\.?(?=[\s,]|$)/i, 'date', (m) => {
    const a = dmy(m[1]!, m[2]!, m[3]);
    const b = a && dmy(m[4]!, m[5]!, m[6] ?? m[3], a); // 28.12–03.01 — конец в следующем году
    if (!a || !b) return false;
    explicit = a;
    explicitEnd = b;
  });
  scan(/(?:^|\s)(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?\.?(?=[\s,]|$)/, 'date', (m) => {
    const iso = dmy(m[1]!, m[2]!, m[3]);
    if (!iso) return false;
    explicit = iso;
  });

  const applied = hits;

  // остаток — chrono на трёх языках, берём самый длинный разбор
  const masked = [...text].map((c, i) => (applied.some((h) => i >= h.start && i < h.end) ? ' ' : c)).join('');
  const local = toLocal(now, tz);
  const [h, mi] = local.time.split(':').map(Number) as [number, number];
  const tomorrowWord = /(^|\s)(tomorrow|завтра|morgen)(?=\s|$)/i.test(masked);
  // «завтра» в 01:30 — это день, который уже наступил по календарю (я ещё не ложился)
  let refDate = local.date;
  if (tomorrowWord && h < 4) refDate = addDays(local.date, -1);
  const [ry, rm, rd] = refDate.split('-').map(Number) as [number, number, number];
  const ref = refDate === local.date ? new Date(ry, rm - 1, rd, h, mi) : new Date(ry, rm - 1, rd, 23, 59);
  const certainDay = (c: chrono.ParsedComponents) => c.isCertain('day') || c.isCertain('weekday');
  // без единой уверенной части — не дата; есть явная dd.mm — от chrono нужно только время («день рождения 14.10»: «день» для него — сегодня)
  const results = ([chrono.en, chrono.ru, chrono.de].map((p) => p.parse(masked, ref, { forwardDate: true })[0]).filter(Boolean) as chrono.ParsedResult[]).filter((r) =>
    explicit ? r.start.isCertain('hour') : certainDay(r.start) || r.start.isCertain('hour') || r.start.isCertain('month'),
  );
  const best = results.sort((a, b) => b.text.length - a.text.length)[0];
  const hm = (c: chrono.ParsedComponents) => `${String(c.get('hour')).padStart(2, '0')}:${String(c.get('minute') ?? 0).padStart(2, '0')}`;
  const ymd = (c: chrono.ParsedComponents) => `${c.get('year')}-${String(c.get('month')).padStart(2, '0')}-${String(c.get('day')).padStart(2, '0')}`;
  let due: Local | null = null;
  if (best && !ignore.includes(best.index)) {
    const s = best.start;
    const hasTime = s.isCertain('hour');
    const time = hasTime ? hm(s) : null;
    let dateCertain = certainDay(s);
    let date = ymd(s);
    // «fri 15-16»: день понял один язык, время — другой; склеиваем, если куски не пересекаются
    const dayOf = dateCertain ? null : results.find((r) => r !== best && certainDay(r.start) && !ignore.includes(r.index) && (r.index + r.text.length <= best.index || r.index >= best.index + best.text.length));
    if (dayOf) {
      date = ymd(dayOf.start);
      dateCertain = true;
      applied.push({ start: dayOf.index, end: dayOf.index + dayOf.text.length, kind: 'date' });
    }
    due = { date: explicit ?? (dateCertain || !out.repeat ? date : local.date), time };
    if (!dateCertain && !explicit && hasTime && date > local.date && !out.repeat) out.warnings.push(`${time} has passed today — set for tomorrow`);
    applied.push({ start: best.index, end: best.index + best.text.length, kind: 'date' });
    if (mode === 'event' && best.end && best.end.isCertain('hour') && time) {
      const sameDay = !certainDay(best.end) || ymd(best.end) === ymd(s);
      out.end = { date: sameDay ? due.date : ymd(best.end), time: hm(best.end) };
    }
  } else if (explicit) due = { date: explicit, time: null };
  if (mode === 'event' && explicitEnd && due && !due.time) out.end = { date: explicitEnd, time: null };

  if (out.repeat) {
    try {
      out.repeatText = describeRule(out.repeat);
    } catch (e) {
      out.warnings.push((e as Error).message);
      out.repeat = null;
    }
  }
  // повтор без явной даты — ближайшее вхождение с сегодняшнего дня
  if (out.repeat && (!due || (!explicit && !(best && (best.start.isCertain('day') || best.start.isCertain('weekday')))))) {
    const start = { date: local.date, time: due?.time ?? null };
    due = nextOccurrence(out.repeat, start, now - 1, tz) ?? start;
  }
  out.due = due;

  // отдельное напоминание: часовой/минутный повтор или строка начинается с «напомни …» без «за»
  const standalone = mode === 'todo' && ((out.repeat && isSubDaily(out.repeat)) || (/^\s*(remind me to|напомни(ть)?\s+(?!за)|erinnere mich)/i.test(text) && !out.reminders.some((r) => 'offsetMin' in r)));
  if (standalone) out.kind = 'reminder';
  if (out.kind === 'task' && out.repeat && isSubDaily(out.repeat)) out.warnings.push(mode === 'event' ? 'Events repeat daily or less often' : 'Hourly repeats are for reminders only');
  if (out.end && out.due && `${out.end.date} ${out.end.time ?? ''}` <= `${out.due.date} ${out.due.time ?? ''}` && out.end.time) out.end = { date: addDays(out.due.date, 1), time: out.end.time }; // 22–01 — через полночь
  for (const r of out.reminders) if ('at' in r && !r.at.date) r.at.date = due?.date ?? local.date;

  out.spans = applied.map((x) => ({ start: x.start, end: x.end, kind: x.kind, text: text.slice(x.start, x.end) })).sort((a, b) => a.start - b.start);
  let title = [...text].map((c, i) => (applied.some((x) => i >= x.start && i < x.end) ? ' ' : c)).join('');
  if (out.kind === 'reminder') title = title.replace(/^\s*(remind me to|напомни(ть)?|erinnere mich( daran)?,?)\s+/i, '');
  out.title = title.replace(/\s+/g, ' ').trim().replace(/(\s+(on|at|by|am|um|bis|в|во|на|к|до))+$/i, '');
  if (/(^|\s)(next|nächste[nrs]?|следующ[а-яё]*|через|in \d+|übermorgen|послезавтра)(?=\s|$)/iu.test(out.title)) out.warnings.push('Some words look like a date but were not understood');
  return out;
}
