// Календарь (5.3): свободные окна в рабочих часах, пересечения, даты вхождений своих событий.
import { describe, expect, it } from 'vitest';
import { freeSlots, markOverlaps, occurrenceDates, overlapsWith, toInstant, type CalItem } from '../src/index.ts';

const TZ = 'Europe/Berlin';
const at = (date: string, time: string) => new Date(toInstant({ date, time }, TZ)).toISOString();
const item = (title: string, s: string, e: string, extra: Partial<CalItem> = {}): CalItem => ({
  id: title, kind: 'event', source: 'mine', sourceKind: 'mine', sourceName: 'Mine', title, location: null, description: null,
  start: at('2026-10-08', s), end: at('2026-10-08', e), allDay: false, startDate: '2026-10-08', endDate: '2026-10-08', startTime: s, endTime: e, busy: true, ...extra,
});

describe('свободные окна и пересечения', () => {
  const day = [
    item('Lecture', '10:00', '11:30'),
    item('Dentist', '11:00', '12:00'),
    item('Office hours', '13:00', '18:00', { busy: false }), // TRANSP:TRANSPARENT
    item('Trip', '00:00', '00:00', { allDay: true, start: at('2026-10-08', '00:00'), end: at('2026-10-09', '00:00') }),
    item('Call bank', '15:00', '15:30', { kind: 'todo', busy: false }),
    item('Late', '22:30', '23:59'),
  ];
  it('прозрачное, «весь день» и todo время не занимают; рабочие часы режут края', () => {
    expect(freeSlots(day, '2026-10-08', { from: '07:00', to: '23:00' }, 30, TZ)).toEqual([
      { start: '07:00', end: '10:00' },
      { start: '12:00', end: '22:30' },
    ]);
    expect(freeSlots(day, '2026-10-08', { from: '09:00', to: '12:30' }, 45, TZ)).toEqual([{ start: '09:00', end: '10:00' }]);
  });
  it('пересечения только у занятых событий со временем', () => {
    markOverlaps(day);
    expect(day.filter((i) => i.overlaps).map((i) => [i.title, i.overlaps])).toEqual([
      ['Lecture', ['Dentist']],
      ['Dentist', ['Lecture']],
    ]);
    expect(overlapsWith(day, toInstant({ date: '2026-10-08', time: '11:15' }, TZ), toInstant({ date: '2026-10-08', time: '11:45' }, TZ)).map((i) => i.title)).toEqual(['Lecture', 'Dentist']);
  });
});

describe('occurrenceDates', () => {
  it('COUNT от начала, UNTIL, окно', () => {
    expect(occurrenceDates('FREQ=WEEKLY;COUNT=3', '2026-10-05', '2026-10-01', '2026-12-31')).toEqual(['2026-10-05', '2026-10-12', '2026-10-19']);
    expect(occurrenceDates('FREQ=WEEKLY;COUNT=3', '2026-10-05', '2026-10-13', '2026-12-31')).toEqual(['2026-10-19']);
    expect(occurrenceDates('FREQ=DAILY;UNTIL=20261007', '2026-10-05', '2026-10-01', '2026-10-31')).toEqual(['2026-10-05', '2026-10-06', '2026-10-07']);
    expect(occurrenceDates('FREQ=MONTHLY;BYMONTHDAY=31', '2026-10-31', '2026-11-01', '2027-01-31')).toEqual(['2026-11-30', '2026-12-31', '2027-01-31']);
    expect(() => occurrenceDates('FREQ=HOURLY', '2026-10-05', '2026-10-05', '2026-10-06')).toThrow(/daily or less often/);
  });
});
