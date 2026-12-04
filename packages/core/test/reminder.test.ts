import { describe, expect, it } from 'vitest';
import { NewReminder, ReminderRepeat } from '../src/reminder.ts';

describe('напоминания', () => {
  it('повтор — RRULE из поддерживаемого подмножества (5.2)', () => {
    for (const ok of ['FREQ=DAILY', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'FREQ=MINUTELY;INTERVAL=30', 'FREQ=HOURLY;INTERVAL=2', 'FREQ=MONTHLY;BYMONTHDAY=-1'])
      expect(ReminderRepeat.safeParse(ok).success, ok).toBe(true);
    for (const bad of ['daily', 'FREQ=SECONDLY', 'FREQ=MINUTELY;INTERVAL=5', 'FREQ=DAILY;X=1', 'every 30m; rm -rf']) expect(ReminderRepeat.safeParse(bad).success, bad).toBe(false);
    expect(NewReminder.safeParse({ text: '  ', dueAt: '2026-10-01T09:00:00+02:00' }).success).toBe(false);
  });
});
