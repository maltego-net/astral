// Календарь (5.3): подписки iCal только на чтение, мои события на RRULE-подмножестве 5.2, общий список для экрана и агентов.
// Здесь схемы и чистые правила (пересечения, свободные окна) — их зовут и оркестратор, и веб.
import { z } from 'zod';
import { toInstant, toLocal } from './recurrence.ts';
import { Due, LocalTime, TaskRepeat } from './todo.ts';

export const SourceKind = z.enum(['uni', 'personal', 'other']);
export type SourceKind = z.infer<typeof SourceKind>;
/** Что агенты видят из источника: full — заголовок и место, busy — только «Busy» и время, hidden — ничего. */
export const AgentVisibility = z.enum(['full', 'busy', 'hidden']);
export type AgentVisibility = z.infer<typeof AgentVisibility>;

export const NewSource = z.strictObject({
  name: z.string().trim().min(1).max(60),
  url: z.string().trim().min(1).max(2_000),
  kind: SourceKind,
  agentVisibility: AgentVisibility.optional(),
  defaultReminderMin: z.number().int().min(0).max(1_440).nullable().optional(),
});
export type NewSource = z.infer<typeof NewSource>;
export const SourcePatch = NewSource.partial()
  .extend({ enabled: z.boolean().optional() })
  .refine((p) => Object.keys(p).length > 0, 'empty patch');
export type SourcePatch = z.infer<typeof SourcePatch>;

/** Подписка, как её видит клиент: без ссылки, только подсказка `calendar.google.com/…a1b2`. */
export interface CalSource {
  id: string;
  name: string;
  kind: SourceKind;
  urlHint: string;
  agentVisibility: AgentVisibility;
  defaultReminderMin: number | null;
  enabled: boolean;
  lastOkAt: string | null;
  lastError: string | null;
  errorCount: number;
  events: number;
  rangeFrom: string | null;
  rangeTo: string | null;
  warning: string | null;
}

const EventTitle = z.string().trim().min(1, 'Add a title').max(200);
/** Моё событие: местные дата и время в USER_TZ; без конца — длительность по умолчанию, у «весь день» — один день. */
export const NewEvent = z
  .strictObject({
    title: EventTitle,
    start: Due,
    end: Due.nullable().optional(),
    repeat: TaskRepeat.nullable().optional(),
    location: z.string().trim().max(200).optional(),
    notes: z.string().max(10_000).optional(),
    /** За сколько минут напомнить (до 3). */
    reminders: z.array(z.number().int().min(0).max(43_200)).max(3).optional(),
  })
  .superRefine((e, ctx) => {
    if (!e.end) return;
    if ((e.start.time === null) !== (e.end.time === null)) ctx.addIssue({ code: 'custom', message: 'Start and end are both all-day or both timed' });
    else if (`${e.end.date} ${e.end.time ?? ''}` < `${e.start.date} ${e.start.time ?? ''}`) ctx.addIssue({ code: 'custom', message: 'The event ends before it starts' });
  });
export type NewEvent = z.infer<typeof NewEvent>;
export const EventPatch = z
  .strictObject({
    title: EventTitle,
    start: Due,
    end: Due.nullable(),
    repeat: TaskRepeat.nullable(),
    location: z.string().trim().max(200),
    notes: z.string().max(10_000),
    reminders: z.array(z.number().int().min(0).max(43_200)).max(3),
  })
  .partial()
  .refine((p) => Object.keys(p).length > 0, 'empty patch');
export type EventPatch = z.infer<typeof EventPatch>;

/** Рабочие часы для шкалы дня и свободных окон. */
export const WorkHours = z.strictObject({ from: LocalTime, to: LocalTime });
export type WorkHours = z.infer<typeof WorkHours>;

/** Строка объединённого списка: вхождение подписки, моё событие или todo со временем. */
export interface CalItem {
  /** Стабильный ключ строки. */
  id: string;
  kind: 'event' | 'todo';
  /** 'mine' — моё событие, 'todo' — задача, иначе id подписки. */
  source: string;
  sourceKind: 'mine' | 'todo' | SourceKind;
  sourceName: string;
  title: string;
  location: string | null;
  /** Только для меня (агентам не уходит никогда): текст без HTML. */
  description: string | null;
  /** Моменты (ISO); у «весь день» — полночь первого дня и полночь после последнего. */
  start: string;
  end: string;
  allDay: boolean;
  /** Местные даты (конец включительно) и время. */
  startDate: string;
  endDate: string;
  startTime: string | null;
  endTime: string | null;
  /** TRANSP:TRANSPARENT и todo — не занимают время. */
  busy: boolean;
  /** Моё событие: id и дата вхождения (для skip). */
  eventId?: string;
  occurrenceDate?: string;
  repeat?: string | null;
  createdBy?: string;
  /** Подписка: UID (скрыть событие). */
  uid?: string;
  todoId?: string;
  done?: boolean;
  /** Заголовки пересекающихся занятых событий. */
  overlaps?: string[];
}

export interface CalRange {
  from: string;
  to: string;
  tz: string;
  items: CalItem[];
  sources: { id: string; name: string; kind: CalItem['sourceKind'] }[];
  workHours: WorkHours;
}

const timed = (i: CalItem) => i.kind === 'event' && i.busy && !i.allDay;

/** Пересечения занятых событий со временем: каждому — заголовки тех, с кем он одновременно. */
export function markOverlaps(items: CalItem[]): CalItem[] {
  const busy = items.filter(timed).sort((a, b) => a.start.localeCompare(b.start));
  for (let i = 0; i < busy.length; i++) {
    const a = busy[i]!;
    for (let j = i + 1; j < busy.length && busy[j]!.start < a.end; j++) {
      const b = busy[j]!;
      (a.overlaps ??= []).push(b.title);
      (b.overlaps ??= []).push(a.title);
    }
  }
  return items;
}

/** Что из занятого пересекается с интервалом [start, end) — чип «Overlaps: …» при создании. */
export const overlapsWith = (items: CalItem[], start: number, end: number) =>
  items.filter((i) => timed(i) && Date.parse(i.start) < end && Date.parse(i.end) > start);

/**
 * Свободные окна дня в рабочих часах: занятые события со временем вычитаются, «весь день» и todo время не занимают.
 * Возвращает местное время `HH:MM`; окно короче minMinutes отбрасывается.
 */
export function freeSlots(items: CalItem[], date: string, work: WorkHours, minMinutes: number, tz: string): { start: string; end: string }[] {
  const from = toInstant({ date, time: work.from }, tz);
  const to = toInstant({ date, time: work.to }, tz);
  const busy = items
    .filter(timed)
    .map((i) => [Math.max(from, Date.parse(i.start)), Math.min(to, Date.parse(i.end))] as const)
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  const out: { start: string; end: string }[] = [];
  let cur = from;
  for (const [s, e] of [...busy, [to, to] as const]) {
    if (s - cur >= minMinutes * 60_000) out.push({ start: toLocal(cur, tz).time, end: toLocal(s, tz).time });
    cur = Math.max(cur, e);
  }
  return out;
}
