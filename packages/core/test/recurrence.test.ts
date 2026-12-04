import { describe, expect, it } from 'vitest';
import { describeRule, nextOccurrence, parseRule, toInstant, toLocal } from '../src/recurrence.ts';

const TZ = 'Europe/Berlin';
const at = (date: string, time: string) => toInstant({ date, time }, TZ);
const next = (rule: string, date: string, time: string | null, after: number) => nextOccurrence(rule, { date, time }, after, TZ);

describe('часовые пояса', () => {
  it('местное ↔ момент, летом и зимой', () => {
    expect(new Date(at('2026-07-01', '08:00')).toISOString()).toBe('2026-07-01T06:00:00.000Z');
    expect(new Date(at('2026-12-01', '08:00')).toISOString()).toBe('2026-12-01T07:00:00.000Z');
    expect(toLocal(Date.parse('2026-12-01T07:00:00Z'), TZ)).toEqual({ date: '2026-12-01', time: '08:00' });
  });
  it('02:30 в ночь перехода на летнее (нет такого времени) → 03:30; на зимнее (два раза) → первое', () => {
    expect(toLocal(at('2027-03-28', '02:30'), TZ)).toEqual({ date: '2027-03-28', time: '03:30' });
    expect(new Date(at('2026-10-25', '02:30')).toISOString()).toBe('2026-10-25T00:30:00.000Z'); // ещё летнее, +2
  });
  it('«весь день» — 23:59 местного', () => {
    expect(toLocal(toInstant({ date: '2026-10-05', time: null }, TZ), TZ)).toEqual({ date: '2026-10-05', time: '23:59' });
  });
});

describe('nextOccurrence', () => {
  it('ежедневное 08:00 остаётся 08:00 через оба перехода (T1)', () => {
    expect(next('FREQ=DAILY', '2026-10-24', '08:00', at('2026-10-24', '08:00'))).toEqual({ date: '2026-10-25', time: '08:00' });
    expect(next('FREQ=DAILY', '2026-10-25', '08:00', at('2026-10-25', '08:00'))).toEqual({ date: '2026-10-26', time: '08:00' });
    const winter = toInstant({ date: '2026-10-26', time: '08:00' }, TZ);
    expect(new Date(winter).toISOString()).toBe('2026-10-26T07:00:00.000Z');
    expect(next('FREQ=DAILY', '2027-03-27', '08:00', at('2027-03-27', '09:00'))).toEqual({ date: '2027-03-28', time: '08:00' });
    expect(new Date(at('2027-03-28', '08:00')).toISOString()).toBe('2027-03-28T06:00:00.000Z');
  });
  it('каждые 3 дня, раз в 2 недели по пн и ср', () => {
    expect(next('FREQ=DAILY;INTERVAL=3', '2026-10-01', null, at('2026-10-02', '12:00'))).toEqual({ date: '2026-10-04', time: null });
    // 2026-10-05 — понедельник
    const r = 'FREQ=WEEKLY;BYDAY=MO,WE;INTERVAL=2';
    expect(next(r, '2026-10-05', '10:00', at('2026-10-05', '11:00'))).toEqual({ date: '2026-10-07', time: '10:00' });
    expect(next(r, '2026-10-05', '10:00', at('2026-10-07', '11:00'))).toEqual({ date: '2026-10-19', time: '10:00' });
  });
  it('по будням', () => {
    const r = 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
    expect(next(r, '2026-10-09', '09:00', at('2026-10-09', '10:00'))).toEqual({ date: '2026-10-12', time: '09:00' }); // пт → пн
  });
  it('3-е число, последний день, 31-е в коротком месяце, первый понедельник', () => {
    expect(next('FREQ=MONTHLY;BYMONTHDAY=3', '2026-10-03', '09:00', at('2026-10-03', '10:00'))).toEqual({ date: '2026-11-03', time: '09:00' });
    expect(next('FREQ=MONTHLY;BYMONTHDAY=-1', '2027-01-31', null, at('2027-02-01', '00:00'))).toEqual({ date: '2027-02-28', time: null });
    expect(next('FREQ=MONTHLY;BYMONTHDAY=31', '2026-10-31', null, at('2026-11-01', '00:00'))).toEqual({ date: '2026-11-30', time: null });
    expect(next('FREQ=MONTHLY;BYDAY=1MO', '2026-10-05', '09:00', at('2026-10-05', '10:00'))).toEqual({ date: '2026-11-02', time: '09:00' });
    expect(next('FREQ=MONTHLY;BYDAY=-1FR', '2026-10-30', null, at('2026-10-31', '00:00'))).toEqual({ date: '2026-11-27', time: null });
  });
  it('раз в год; 29.02 → 28.02 в невисокосный', () => {
    expect(next('FREQ=YEARLY', '2028-02-29', null, at('2028-03-01', '00:00'))).toEqual({ date: '2029-02-28', time: null });
  });
  it('UNTIL заканчивает правило', () => {
    expect(next('FREQ=DAILY;UNTIL=20261010', '2026-10-09', null, at('2026-10-10', '00:00'))).toEqual({ date: '2026-10-10', time: null });
    expect(next('FREQ=DAILY;UNTIL=2026-10-10', '2026-10-10', null, at('2026-10-11', '00:00'))).toBeNull();
  });
  it('просроченная на неделю: только ближайшее будущее, без пропущенных вхождений', () => {
    expect(next('FREQ=DAILY', '2026-09-28', '08:00', at('2026-10-05', '12:00'))).toEqual({ date: '2026-10-06', time: '08:00' });
  });
  it('каждые 2 часа — от времени старта, без копления', () => {
    expect(next('FREQ=HOURLY;INTERVAL=2', '2026-10-05', '08:00', at('2026-10-05', '13:30'))).toEqual({ date: '2026-10-05', time: '14:00' });
  });
});

describe('parseRule', () => {
  it('отказы с понятным текстом', () => {
    expect(() => parseRule('FREQ=SECONDLY')).toThrow(/unsupported FREQ/);
    expect(() => parseRule('FREQ=MINUTELY;INTERVAL=5')).toThrow(/≥ 15/);
    expect(() => parseRule('FREQ=WEEKLY;BYSETPOS=1')).toThrow(/unsupported part/);
    expect(() => parseRule('INTERVAL=2')).toThrow(/FREQ is required/);
    expect(() => parseRule('FREQ=WEEKLY;BYDAY=1MO')).toThrow(/MONTHLY/);
  });
  it('человеческий текст', () => {
    expect(describeRule('FREQ=WEEKLY;BYDAY=MO;INTERVAL=2')).toBe('Every 2 weeks on Mo');
    expect(describeRule('FREQ=MONTHLY;BYMONTHDAY=3')).toBe('Every month on the 3rd');
    expect(describeRule('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR')).toBe('Weekdays');
    expect(describeRule('FREQ=MONTHLY;BYDAY=1MO')).toBe('Every month on 1st Mo');
  });
});
