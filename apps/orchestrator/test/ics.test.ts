// Разворачивание чужих iCal (5.3): пояса, DST, EXDATE/RECURRENCE-ID/CANCELLED, all-day, DURATION, TRANSP, битый файл.
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { expandIcs, plainText } from '../src/ics.ts';

const TZ = 'Europe/Berlin';
const W = { from: '2026-09-05', to: '2027-04-03' };
const ics = (f: string) => fs.readFileSync(new URL(`./fixtures/ics/${f}`, import.meta.url), 'utf8');
const run = (f: string) => expandIcs(ics(f), W, TZ).items;

describe('expandIcs', () => {
  it('Google: VTIMEZONE, еженедельная 10:00 остаётся 10:00 местного после 25.10.2026 (DST)', () => {
    const sync = run('google.ics').filter((o) => o.title === 'Weekly sync');
    expect(sync.map((o) => o.startAt)).toEqual(['2026-10-19T08:00:00.000Z', '2026-10-26T09:00:00.000Z', '2026-11-02T09:00:00.000Z', '2026-11-09T09:00:00.000Z']);
    expect(sync[0]).toMatchObject({ location: 'Zoom', startDate: '2026-10-19', allDay: false });
    expect(sync[0]!.description).toBe('Join: zoom.test/j/1\nPasscode: 4242'); // без HTML, ссылка — текстом
  });

  it('вуз: TZID без VTIMEZONE, EXDATE, перенос по RECURRENCE-ID, отменённое вхождение и событие целиком', () => {
    const items = run('uni.ics');
    expect(items.every((o) => o.title === 'Mathematik')).toBe(true); // Physik отменена целиком
    expect(items.map((o) => `${o.startDate} ${o.startAt.slice(11, 16)} ${o.location}`)).toEqual([
      '2026-10-01 08:00 Hörsaal A',
      '2026-10-08 08:00 Hörsaal A',
      // 15.10 — EXDATE; 22.10 перенесена на пятницу 14:00; 29.10 отменена
      '2026-10-23 12:00 Raum 2',
      '2026-11-05 09:00 Hörsaal A', // после перехода — 10:00 CET
    ]);
  });

  it('all-day на 3 дня: DTEND не включительно', () => {
    expect(run('allday.ics')[0]).toMatchObject({ allDay: true, startDate: '2026-11-05', endDate: '2026-11-07', startAt: '2026-11-04T23:00:00.000Z', endAt: '2026-11-07T23:00:00.000Z' });
  });

  it('плавающее время — USER_TZ; Windows-имя пояса — по таблице', () => {
    expect(run('floating.ics')[0]!.startAt).toBe('2026-10-10T07:00:00.000Z');
    expect(run('windows-tz.ics')[0]!.startAt).toBe('2026-10-12T13:00:00.000Z');
  });

  it('DURATION без DTEND; TRANSP:TRANSPARENT сохраняется', () => {
    expect(run('duration.ics')[0]).toMatchObject({ startAt: '2026-10-09T12:00:00.000Z', endAt: '2026-10-09T13:30:00.000Z' });
    expect(run('transparent.ics')[0]!.transp).toBe('TRANSPARENT');
  });

  it('окно режет прошлое и будущее; битый файл — ошибка', () => {
    expect(expandIcs(ics('google.ics'), { from: '2026-11-01', to: '2026-11-05' }, TZ).items.map((o) => o.startDate)).toEqual(['2026-11-02']);
    expect(() => expandIcs(ics('broken.ics'), W, TZ)).toThrow(/broken/);
  });

  it('plainText: теги, сущности, длина', () => {
    expect(plainText('<b>a</b>&amp;b<br/>c', 100)).toBe('a&b\nc');
    expect(plainText('x'.repeat(50), 10)).toHaveLength(10);
  });
});
