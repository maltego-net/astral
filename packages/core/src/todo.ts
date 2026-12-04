// Мои todo (5.2): строки tasks с assignee = 'me'; срок — местные дата и время в USER_TZ, повтор — подмножество RRULE.
import { z } from 'zod';
import { TaskPriority } from './task.ts';
import { isSubDaily, parseRule } from './recurrence.ts';

export const LocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
export const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');
export const Due = z.strictObject({ date: LocalDate, time: LocalTime.nullable() });
export type Due = z.infer<typeof Due>;

/** RRULE из поддерживаемого подмножества (parseRule бросает понятную ошибку). */
export const RepeatRule = z.string().max(200).superRefine((s, ctx) => {
  try {
    parseRule(s);
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: (e as Error).message });
  }
});
/** У задачи — не чаще раза в день: часовые повторы только у отдельных напоминаний. */
export const TaskRepeat = RepeatRule.refine((s) => !isSubDaily(s), 'hourly repeats are for reminders only');

/** Список: нижний регистр, латиница, цифры и дефис. */
export const ListName = z.string().trim().toLowerCase().regex(/^[a-z0-9-]{1,24}$/, 'list: a-z, 0-9, -');

/** Напоминание задачи: за N минут до срока или в своё время. */
export const TodoReminderIn = z.union([z.strictObject({ offsetMin: z.number().int().min(0).max(60 * 24 * 60) }), z.strictObject({ at: Due.extend({ time: LocalTime }) })]);
export type TodoReminderIn = z.infer<typeof TodoReminderIn>;

const Title = z.string().trim().min(1, 'Add a title').max(200);

export const NewTodo = z.strictObject({
  title: Title,
  notes: z.string().max(10_000).optional(),
  due: Due.nullable().optional(),
  repeat: TaskRepeat.nullable().optional(),
  repeatFrom: z.enum(['schedule', 'completion']).optional(),
  list: ListName.optional(),
  priority: TaskPriority.optional(),
  reminders: z.array(TodoReminderIn).max(3).optional(),
  urgent: z.boolean().optional(),
});
export type NewTodo = z.infer<typeof NewTodo>;

/** Секция задач (Работа, Дом, Проекты…): id — значение поля list задачи, name — как показывать (любой язык). */
/** color — номер цвета (--cat-N); пока секцию не переставляли, цвет берётся по месту в списке. */
export const TodoSection = z.strictObject({ id: ListName, name: z.string().trim().min(1).max(40), color: z.number().int().min(1).max(7).optional() });
export type TodoSection = z.infer<typeof TodoSection>;
/** Весь список секций по порядку; id не повторяются. Inbox есть всегда и сюда не входит. */
export const TodoSections = z
  .array(TodoSection)
  .max(50)
  .refine((l) => new Set(l.map((x) => x.id)).size === l.length, 'section ids must be unique')
  .refine((l) => !l.some((x) => x.id === 'inbox'), 'inbox is built in');

export const TodoPatch = NewTodo.partial().refine((p) => Object.keys(p).length > 0, 'empty patch');
export type TodoPatch = z.infer<typeof TodoPatch>;

export interface TodoReminder {
  id: string;
  offsetMin: number | null;
  dueAt: string;
  status: string;
  urgent: boolean;
}

export interface Todo {
  id: string;
  title: string;
  notes: string;
  status: 'backlog' | 'in_progress' | 'done' | 'cancelled' | string;
  priority: TaskPriority;
  due: Due | null;
  /** Производное: момент срока (весь день — 23:59 местного), для сортировки. */
  dueAt: string | null;
  repeat: string | null;
  repeatText: string | null;
  repeatFrom: 'schedule' | 'completion';
  list: string;
  /** 'me' или id агента (чип «from Sweden»). */
  createdBy: string | null;
  completedAt: string | null;
  reminders: TodoReminder[];
  createdAt: string;
  updatedAt: string;
}

/** Группы экрана Today одним ответом. */
export interface TodayView {
  today: string;
  overdue: Todo[];
  todayItems: Todo[];
  tomorrow: Todo[];
  upcoming: Todo[];
  nodate: Todo[];
  done: (Todo & { occurrenceDate: string | null; completedAt: string })[];
  /** Отдельные напоминания сегодня (колокольчик). */
  reminders: { id: string; text: string; dueAt: string; repeat: string | null }[];
}
