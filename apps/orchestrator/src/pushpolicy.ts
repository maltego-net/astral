// Правила пушей (5.2): тихие часы, кто проходит ночью, Urgency/TTL для web-push. Чистые функции — состояние (outbox,
// лимит частоты) держит push.ts. Время — в USER_TZ, а не в поясе процесса.
import { toInstant, toLocal, addDays } from '@kityz/core';

export interface NotifySettings {
  /** `23:00-08:00`, через полночь; null — без тихих часов. */
  quietHours: string | null;
  /** Утро сб/вс тихо до этого времени (`10:00`); null — как в будни. */
  weekendQuietUntil: string | null;
  /** Напоминание для задачи «весь день». */
  defaultReminderTime: string;
  tz: string;
}

/** Что за пуш — для решения в тихие часы. Только эти три вещи бывают urgent (ТЗ 5.2 §5). */
export interface PushMeta {
  urgent?: boolean | undefined;
  /** Напоминание или срок задачи: время выбрал я сам. */
  reminder?: boolean | undefined;
  /** Правило повтора напоминания (HOURLY/MINUTELY ночью пропускаются). */
  repeat?: string | null | undefined;
  /** Утренний бриф и недельный обзор (5.5): расписание, которое выбрал я, — как напоминание с моим временем. */
  brief?: boolean | undefined;
  /** Одобрение — Urgency normal. */
  approval?: boolean | undefined;
}

export type Decision = 'send' | 'defer' | 'drop';

const mins = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return h * 60 + m;
};
const isWeekend = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`).getUTCDay();
  return d === 0 || d === 6;
};

function window(s: NotifySettings) {
  const m = s.quietHours && /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(s.quietHours);
  return m ? { start: mins(m[1]!), end: mins(m[2]!) } : null;
}
/** Конец тихого утра в этот день (выходные могут быть длиннее). */
const endOn = (date: string, end: number, s: NotifySettings) => (s.weekendQuietUntil && isWeekend(date) ? Math.max(end, mins(s.weekendQuietUntil)) : end);

/** Сейчас тихие часы? */
export function inQuiet(now: number, s: NotifySettings): boolean {
  const w = window(s);
  if (!w) return false;
  const l = toLocal(now, s.tz);
  const t = mins(l.time);
  const end = endOn(l.date, w.end, s);
  return w.start > w.end ? t >= w.start || t < end : t >= w.start && t < end;
}

/** Момент, когда текущие тихие часы закончатся (для дайджеста). Вне тихих часов — now. */
export function quietEnd(now: number, s: NotifySettings): number {
  const w = window(s);
  if (!w || !inQuiet(now, s)) return now;
  const l = toLocal(now, s.tz);
  const t = mins(l.time);
  const today = endOn(l.date, w.end, s);
  const date = t < today ? l.date : addDays(l.date, 1);
  const end = endOn(date, w.end, s);
  return toInstant({ date, time: `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}` }, s.tz);
}

/** send — сейчас; defer — в дайджест в конце тихих часов; drop — пропустить (почасовое напоминание ночью). */
export function pushDecision(m: PushMeta, now: number, s: NotifySettings): Decision {
  if (m.urgent || m.brief || !inQuiet(now, s)) return 'send';
  if (m.reminder) return m.repeat && /FREQ=(HOURLY|MINUTELY)/i.test(m.repeat) ? 'drop' : 'send';
  return 'defer';
}

/** Web Push Urgency и TTL (сек). */
export function delivery(m: PushMeta): { urgency: 'high' | 'normal' | 'low'; TTL: number } {
  if (m.urgent) return { urgency: 'high', TTL: 24 * 3600 };
  if (m.reminder) return { urgency: 'high', TTL: 3600 };
  if (m.approval) return { urgency: 'normal', TTL: 12 * 3600 };
  return { urgency: 'low', TTL: 12 * 3600 };
}
