import { z } from 'zod';
import { EntityId } from './ids.ts';
import { RepeatRule } from './todo.ts';

/** Правило повтора — RRULE из поддерживаемого подмножества (5.2); `null` — одноразовое напоминание. */
export const ReminderRepeat = RepeatRule;
export type ReminderRepeat = z.infer<typeof ReminderRepeat>;

export const ReminderStatus = z.enum(['pending', 'sent', 'done', 'cancelled']);
export type ReminderStatus = z.infer<typeof ReminderStatus>;

const Text = z.string().trim().min(1).max(500);
const When = z.iso.datetime({ offset: true });

export const Reminder = z.strictObject({
  id: EntityId,
  text: Text,
  dueAt: When,
  repeat: ReminderRepeat.nullable(),
  status: ReminderStatus,
  createdAt: When,
  /** Напоминание задачи (5.2); null — отдельное. */
  taskId: z.string().nullable(),
  /** За N минут до срока задачи; null — своё время. */
  offsetMin: z.number().int().nullable(),
  /** Проходит тихие часы. */
  urgent: z.boolean(),
  /** Напоминание моего события (5.3); null — нет. */
  eventId: z.string().nullable(),
});
export type Reminder = z.infer<typeof Reminder>;

export const NewReminder = z.strictObject({ text: Text, dueAt: When, repeat: ReminderRepeat.nullable().optional(), urgent: z.boolean().optional() });
export type NewReminder = z.infer<typeof NewReminder>;

export const ReminderPatch = z
  .strictObject({ text: Text, dueAt: When, repeat: ReminderRepeat.nullable(), status: ReminderStatus, urgent: z.boolean() })
  .partial()
  .refine((p) => Object.keys(p).length > 0, 'empty patch');
export type ReminderPatch = z.infer<typeof ReminderPatch>;
