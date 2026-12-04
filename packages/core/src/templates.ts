// Шаблоны (5.4, 5.5) — формат встроенного Templates: {{title}}, {{date}}, {{time}}, {{date:FORMAT}}, {{time:FORMAT}}.
// FORMAT — подмножество moment: YYYY YY GGGG MMMM MMM MM M DD D dddd ddd WW W HH H mm ss, `[литерал]`; неизвестное — как есть.
// Названия дней и месяцев — en / ru / de (TEMPLATE_LOCALE); в ru после числа месяц в родительном («6 октября»).
import { toLocal } from './recurrence.ts';

export type TemplateLocale = 'en' | 'ru' | 'de';
const NAMES: Record<TemplateLocale, { days: string[]; months: string[]; monthsOf?: string[] }> = {
  en: {
    days: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
    months: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  },
  ru: {
    days: ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'],
    months: ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'],
    monthsOf: ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'],
  },
  de: {
    days: ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'],
    months: ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'],
  },
};
const pad = (n: number) => String(n).padStart(2, '0');

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 — воскресенье. */
  weekday: number;
}

/** Момент → местные части в tz (секунды — из самого момента). */
export function localParts(ms: number, tz: string): LocalParts {
  const l = toLocal(ms, tz);
  const [year, month, day] = l.date.split('-').map(Number) as [number, number, number];
  const [hour, minute] = l.time.split(':').map(Number) as [number, number];
  return { year, month, day, hour, minute, second: new Date(ms).getUTCSeconds(), weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

/** Дата `YYYY-MM-DD` → части (время 00:00). */
export function dateParts(date: string): LocalParts {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return { year, month, day, hour: 0, minute: 0, second: 0, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

/** ISO-неделя: год недели и номер (неделя с четвергом; 2026-12-28 … 2027-01-03 — 2026-W53). */
export function isoWeek(p: Pick<LocalParts, 'year' | 'month' | 'day'>): { year: number; week: number } {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day));
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow);
  const y = d.getUTCFullYear();
  return { year: y, week: Math.ceil(((d.getTime() - Date.UTC(y, 0, 1)) / 86_400_000 + 1) / 7) };
}

const TOKENS = /\[([^\]]*)\]|GGGG|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|WW|W|HH|H|mm|ss/g;
export function formatDate(fmt: string, p: LocalParts, locale: TemplateLocale = 'en'): string {
  const n = NAMES[locale] ?? NAMES.en;
  const genitive = !!n.monthsOf && /D\s*MMMM/.test(fmt);
  return fmt.replace(TOKENS, (t: string, literal?: string) => {
    if (literal !== undefined) return literal;
    switch (t) {
      case 'GGGG': return String(isoWeek(p).year);
      case 'YYYY': return String(p.year);
      case 'YY': return pad(p.year % 100);
      case 'MMMM': return (genitive ? n.monthsOf! : n.months)[p.month - 1]!;
      case 'MMM': return n.months[p.month - 1]!.slice(0, 3);
      case 'MM': return pad(p.month);
      case 'M': return String(p.month);
      case 'DD': return pad(p.day);
      case 'D': return String(p.day);
      case 'dddd': return n.days[p.weekday]!;
      case 'ddd': return n.days[p.weekday]!.slice(0, locale === 'en' ? 3 : 2);
      case 'WW': return pad(isoWeek(p).week);
      case 'W': return String(isoWeek(p).week);
      case 'HH': return pad(p.hour);
      case 'H': return String(p.hour);
      case 'mm': return pad(p.minute);
      case 'ss': return pad(p.second);
      default: return t;
    }
  });
}

/** Сдвиг даты шаблона: `-1M` (месяц, 31-е → последний день), `+7d`, `-2w`, `+1y`. Время не меняется. */
export function shiftParts(p: LocalParts, n: number, unit: string): LocalParts {
  const days = unit === 'd' ? n : unit === 'w' ? 7 * n : 0;
  let { year, month, day } = p;
  if (unit === 'M' || unit === 'y') {
    const t = year * 12 + (month - 1) + (unit === 'M' ? n : 12 * n);
    year = Math.floor(t / 12);
    month = (t % 12) + 1;
    day = Math.min(day, new Date(Date.UTC(year, month, 0)).getUTCDate());
  }
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return { ...p, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}

export function renderTemplate(text: string, v: { title: string; now: LocalParts; locale?: TemplateLocale | undefined }): string {
  return text.replace(/\{\{\s*(title|date|time)(?:([+-]\d{1,4})([dwMy]))?(?::([^}]*))?\s*\}\}/gi, (all, key: string, n?: string, unit?: string, fmt?: string) => {
    const k = key.toLowerCase();
    if (k === 'title') return fmt === undefined && !n ? v.title : all;
    const at = n && unit ? shiftParts(v.now, Number(n), unit) : v.now;
    return formatDate(fmt?.trim() || (k === 'date' ? 'YYYY-MM-DD' : 'HH:mm'), at, v.locale);
  });
}
