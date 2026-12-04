import { describe, expect, it } from 'vitest';
import { toInstant } from '@kityz/core';
import { delivery, inQuiet, pushDecision, quietEnd, type NotifySettings } from '../src/pushpolicy.ts';

const S: NotifySettings = { quietHours: '23:00-08:00', weekendQuietUntil: '10:00', defaultReminderTime: '09:00', tz: 'Europe/Berlin' };
const at = (date: string, time: string, tz = S.tz) => toInstant({ date, time }, tz);

describe('тихие часы', () => {
  it('через полночь, в поясе USER_TZ, а не процесса', () => {
    expect(inQuiet(at('2026-10-06', '23:30'), S)).toBe(true); // вт
    expect(inQuiet(at('2026-10-07', '03:00'), S)).toBe(true);
    expect(inQuiet(at('2026-10-07', '08:00'), S)).toBe(false);
    expect(inQuiet(at('2026-10-07', '22:59'), S)).toBe(false);
    // 03:00 в Берлине — это 21:00 в Нью-Йорке накануне: решает USER_TZ
    expect(inQuiet(Date.parse('2026-10-07T01:00:00Z'), S)).toBe(true);
    expect(inQuiet(Date.parse('2026-10-07T01:00:00Z'), { ...S, tz: 'America/New_York' })).toBe(false);
  });
  it('выходные: тихо до 10:00', () => {
    expect(inQuiet(at('2026-10-10', '09:00'), S)).toBe(true); // сб
    expect(inQuiet(at('2026-10-10', '10:00'), S)).toBe(false);
    expect(inQuiet(at('2026-10-12', '09:00'), S)).toBe(false); // пн
  });
  it('конец окна — для дайджеста', () => {
    expect(quietEnd(at('2026-10-06', '23:30'), S)).toBe(at('2026-10-07', '08:00'));
    expect(quietEnd(at('2026-10-10', '02:00'), S)).toBe(at('2026-10-10', '10:00'));
    expect(quietEnd(at('2026-10-09', '23:30'), S)).toBe(at('2026-10-10', '10:00')); // пт ночь → сб утро
    expect(quietEnd(at('2026-10-07', '12:00'), S)).toBe(at('2026-10-07', '12:00'));
  });
  it('без тихих часов — всё сразу', () => {
    expect(inQuiet(at('2026-10-07', '03:00'), { ...S, quietHours: null })).toBe(false);
  });
});

describe('pushDecision', () => {
  const night = at('2026-10-07', '03:00');
  it('ночью: urgent и напоминания с моим временем — сразу, почасовые — пропуск, остальное — в дайджест', () => {
    expect(pushDecision({ urgent: true }, night, S)).toBe('send');
    expect(pushDecision({ reminder: true, repeat: null }, night, S)).toBe('send');
    expect(pushDecision({ reminder: true, repeat: 'FREQ=DAILY' }, night, S)).toBe('send');
    expect(pushDecision({ reminder: true, repeat: 'FREQ=HOURLY;INTERVAL=2' }, night, S)).toBe('drop');
    expect(pushDecision({ approval: true }, night, S)).toBe('defer');
    expect(pushDecision({}, night, S)).toBe('defer');
  });
  it('днём — всё сразу', () => {
    expect(pushDecision({}, at('2026-10-07', '12:00'), S)).toBe('send');
  });
  it('Urgency и TTL', () => {
    expect(delivery({ urgent: true })).toEqual({ urgency: 'high', TTL: 86_400 });
    expect(delivery({ reminder: true })).toEqual({ urgency: 'high', TTL: 3_600 });
    expect(delivery({ approval: true })).toEqual({ urgency: 'normal', TTL: 43_200 });
    expect(delivery({})).toEqual({ urgency: 'low', TTL: 43_200 });
  });
});
