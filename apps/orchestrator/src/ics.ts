// Разворачивание чужих iCal-фидов (5.3) в вхождения окна −30…+180 дней. Полный RRULE, EXDATE, RDATE, RECURRENCE-ID,
// VTIMEZONE — готовая библиотека ical.js (MPL-2.0); наш recurrence.ts — только для своих событий.
// Пояса: VTIMEZONE из файла → ical.js; TZID без описания — IANA или Windows-имя по таблице; плавающее время — USER_TZ.
import ICAL from 'ical.js';
import { addDays, toInstant, toLocal } from '@kityz/core';

export interface Occurrence {
  uid: string;
  recurrenceId: string | null;
  startAt: string;
  endAt: string;
  allDay: boolean;
  startDate: string;
  endDate: string;
  title: string;
  location: string | null;
  description: string | null;
  status: string | null;
  transp: string | null;
}

export const MAX_OCCURRENCES = 20_000;
const ITER_GUARD = 100_000;

/** Windows-имена поясов (Outlook / Exchange) → IANA. Только частые; остальное — USER_TZ. */
const WINDOWS_TZ: Record<string, string> = {
  'W. Europe Standard Time': 'Europe/Berlin',
  'Central Europe Standard Time': 'Europe/Budapest',
  'Central European Standard Time': 'Europe/Warsaw',
  'Romance Standard Time': 'Europe/Paris',
  'GMT Standard Time': 'Europe/London',
  'GTB Standard Time': 'Europe/Bucharest',
  'E. Europe Standard Time': 'Europe/Chisinau',
  'FLE Standard Time': 'Europe/Kyiv',
  'Russian Standard Time': 'Europe/Moscow',
  'Turkey Standard Time': 'Europe/Istanbul',
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles',
  'China Standard Time': 'Asia/Shanghai',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'India Standard Time': 'Asia/Kolkata',
  'AUS Eastern Standard Time': 'Australia/Sydney',
  UTC: 'UTC',
};

const ianaOk = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (t: ICAL.Time) => `${t.year}-${pad(t.month)}-${pad(t.day)}`;

/** Момент начала/конца: зона из VTIMEZONE или UTC — ical.js; TZID без описания и плавающее — через наш toInstant. */
function instant(t: ICAL.Time, userTz: string): number {
  const tzid = t.zone?.tzid;
  if (tzid && tzid !== 'floating') return t.toUnixTime() * 1000;
  const named = (t as unknown as { timezone?: string }).timezone;
  const tz = named ? (ianaOk(named) ? named : (WINDOWS_TZ[named] ?? userTz)) : userTz;
  return toInstant({ date: ymd(t), time: `${pad(t.hour)}:${pad(t.minute)}` }, tz);
}

/** Текст без HTML: теги вон, <br>/<p> — переводы строк, ссылки остаются текстом. */
export function plainText(s: string, max: number): string {
  return s
    .replace(/<\s*(br|\/p|\/div|\/li)\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}
const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? plainText(v, max) : null);

/**
 * Вхождения фида в окне [from, to] (местные даты, включительно). Битый файл — исключение (старые вхождения не трогаем).
 * Больше MAX_OCCURRENCES — обрезка и предупреждение.
 */
export function expandIcs(text: string, window: { from: string; to: string }, userTz: string): { items: Occurrence[]; warning: string | null } {
  let comp: ICAL.Component;
  try {
    comp = new ICAL.Component(ICAL.parse(text));
  } catch {
    throw Object.assign(new Error('The calendar file is broken (not iCalendar)'), { statusCode: 400 });
  }
  if (comp.name !== 'vcalendar') throw Object.assign(new Error('The calendar file is broken (no VCALENDAR)'), { statusCode: 400 });

  const registered: string[] = [];
  for (const vtz of comp.getAllSubcomponents('vtimezone')) {
    const id = vtz.getFirstPropertyValue('tzid');
    if (typeof id === 'string' && !ICAL.TimezoneService.has(id)) (ICAL.TimezoneService.register(vtz), registered.push(id));
  }
  const winFrom = toInstant({ date: window.from, time: '00:00' }, userTz);
  const winTo = toInstant({ date: addDays(window.to, 1), time: '00:00' }, userTz);
  const out: Occurrence[] = [];
  let truncated = false;
  try {
    // мастер и переопределения по UID
    const byUid = new Map<string, { master: ICAL.Component | null; exceptions: ICAL.Component[] }>();
    for (const v of comp.getAllSubcomponents('vevent')) {
      const uid = String(v.getFirstPropertyValue('uid') ?? '');
      if (!uid) continue;
      const g = byUid.get(uid) ?? { master: null, exceptions: [] };
      if (v.hasProperty('recurrence-id')) g.exceptions.push(v);
      else g.master = v;
      byUid.set(uid, g);
    }
    const push = (uid: string, item: ICAL.Event, start: ICAL.Time, end: ICAL.Time | null, recurrenceId: string | null) => {
      const status = str(item.component.getFirstPropertyValue('status'), 20)?.toUpperCase() ?? null;
      if (status === 'CANCELLED') return;
      let s: number, e: number, startDate: string, endDate: string;
      if (start.isDate) {
        startDate = ymd(start);
        const endEx = end && end.isDate && ymd(end) > startDate ? ymd(end) : addDays(startDate, 1); // DTEND не включительно
        endDate = addDays(endEx, -1);
        s = toInstant({ date: startDate, time: '00:00' }, userTz);
        e = toInstant({ date: endEx, time: '00:00' }, userTz);
      } else {
        s = instant(start, userTz);
        e = end ? instant(end, userTz) : s + 3_600_000; // без DTEND и DURATION — 1 ч
        if (e <= s) e = s + 3_600_000;
        startDate = toLocal(s, userTz).date;
        endDate = toLocal(e - 1, userTz).date;
      }
      if (e <= winFrom || s >= winTo) return;
      if (out.length >= MAX_OCCURRENCES) return void (truncated = true);
      out.push({
        uid,
        recurrenceId,
        startAt: new Date(s).toISOString(),
        endAt: new Date(e).toISOString(),
        allDay: start.isDate,
        startDate,
        endDate,
        title: str(item.summary, 200) ?? '(no title)',
        location: str(item.location, 200),
        description: str(item.description, 2_000),
        status,
        transp: str(item.component.getFirstPropertyValue('transp'), 20)?.toUpperCase() ?? null,
      });
    };
    const hasEnd = (c: ICAL.Component) => c.hasProperty('dtend') || c.hasProperty('duration');

    for (const [uid, g] of byUid) {
      if (!g.master) {
        // переопределения без мастера (бывает в выгрузках) — как отдельные события
        for (const x of g.exceptions) {
          const ev = new ICAL.Event(x);
          push(uid, ev, ev.startDate, hasEnd(x) ? ev.endDate : null, String(x.getFirstPropertyValue('recurrence-id')));
        }
        continue;
      }
      const ev = new ICAL.Event(g.master, { exceptions: g.exceptions, strictExceptions: false });
      if (str(g.master.getFirstPropertyValue('status'), 20)?.toUpperCase() === 'CANCELLED') continue; // отменено целиком
      if (!ev.isRecurring()) {
        push(uid, ev, ev.startDate, hasEnd(g.master) ? ev.endDate : null, null);
        continue;
      }
      const it = ev.iterator();
      for (let n = 0, next = it.next(); next && n < ITER_GUARD; n++, next = it.next()) {
        if (instant(next, userTz) >= winTo) break;
        const det = ev.getOccurrenceDetails(next);
        const own = det.item.component;
        push(uid, det.item, det.startDate, own === g.master && !hasEnd(g.master) ? null : det.endDate, next.toString());
      }
    }
  } finally {
    for (const id of registered) ICAL.TimezoneService.remove(id);
  }
  out.sort((a, b) => a.startAt.localeCompare(b.startAt));
  return { items: out, warning: truncated ? `Only the first ${MAX_OCCURRENCES} events were loaded` : null };
}
