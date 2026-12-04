import { describe, expect, it } from 'vitest';
import { deadlineCalc, easterSunday, regionHolidays, type DeadlineRule } from '../src/deadline.ts';

const r = (amount: number, unit: DeadlineRule['unit'], x: Partial<DeadlineRule> = {}): DeadlineRule => ({ direction: 'after', amount, unit, ...x });

describe('deadlineCalc (5.6)', () => {
  it.each([
    ['2026-01-31', r(1, 'months'), '2026-02-28'],
    ['2026-01-30', r(1, 'months'), '2026-02-28'],
    ['2028-01-31', r(1, 'months'), '2028-02-29'], // високосный
    ['2026-02-28', r(1, 'months'), '2026-03-28'],
    ['2026-10-03', r(1, 'months', { endOfMonth: true }), '2026-11-30'],
    ['2026-12-31', r(3, 'months', { direction: 'before' }), '2026-09-30'],
    ['2024-02-29', r(1, 'years'), '2025-02-28'],
    ['2026-12-23', r(3, 'days', { businessDays: true }), '2026-12-29'], // 25./26.12 и выходные не считаются
  ])('%s + %o = %s', (anchor, rule, want) => {
    const x = deadlineCalc(anchor, rule, 'none', null, 'DE-BB');
    expect(x.date).toBe(want);
    expect(x.explanation.length).toBeGreaterThan(0);
  });

  it('Widerspruch: 03.10.2026 + 1 Monat = 03.11.2026, рабочий день', () => {
    const x = deadlineCalc('2026-10-03', r(1, 'months'), 'forward', '2026-11-03');
    expect(x).toMatchObject({ date: '2026-11-03', safeDate: '2026-11-03', ambiguous: false });
    expect(x.explanation[0]).toBe('03.10.2026 + 1 month = 03.11.2026 (Tuesday)');
    expect(x.explanation[1]).toBe('a working day → no shift');
  });

  it('перенос через 31.10 в DE-BB: forward / backward, безопасная — самая ранняя', () => {
    const f = deadlineCalc('2028-10-21', r(10, 'days'), 'forward', null, 'DE-BB');
    expect(f).toMatchObject({ date: '2028-11-01', safeDate: '2028-10-31', ambiguous: true });
    expect(f.explanation.join('\n')).toMatch(/Reformationstag, a public holiday \(DE-BB\) → moved forward to 01\.11\.2028/);
    const b = deadlineCalc('2028-10-21', r(10, 'days'), 'backward', null, 'DE-BB');
    expect(b).toMatchObject({ date: '2028-10-30', safeDate: '2028-10-30' });
  });

  it('перенос через выходные', () => {
    expect(deadlineCalc('2026-10-03', r(1, 'weeks'), 'forward').date).toBe('2026-10-12');
    expect(deadlineCalc('2026-10-03', r(1, 'weeks'), 'backward').date).toBe('2026-10-09');
    expect(deadlineCalc('2026-10-03', r(1, 'weeks'), 'none').date).toBe('2026-10-10');
  });

  it('дата Legal расходится → обе, напоминание на более раннюю', () => {
    const x = deadlineCalc('2026-10-03', r(1, 'months'), 'forward', '2026-11-02');
    expect(x).toMatchObject({ date: '2026-11-03', safeDate: '2026-11-02', ambiguous: true });
    expect(deadlineCalc('2026-10-03', r(1, 'months'), 'forward', '2026-11-20').safeDate).toBe('2026-11-03');
  });
});

describe('праздники региона', () => {
  it('Пасха 2026–2028', () => {
    expect([2026, 2027, 2028].map(easterSunday)).toEqual(['2026-04-05', '2027-03-28', '2028-04-16']);
  });
  it.each([
    [2026, ['2026-04-03', '2026-04-06', '2026-05-14', '2026-05-25']],
    [2027, ['2027-03-26', '2027-03-29', '2027-05-06', '2027-05-17']],
    [2028, ['2028-04-14', '2028-04-17', '2028-05-25', '2028-06-05']],
  ])('%i: подвижные праздники и Reformationstag', (y, moving) => {
    const h = regionHolidays(y, 'DE-BB');
    expect(h.size).toBe(10);
    for (const d of moving) expect(h.has(d)).toBe(true);
    expect(h.get(`${y}-10-31`)).toBe('Reformationstag');
  });
  it('без региона праздников нет; земли различаются; Buß- und Bettag — среда перед 23.11', () => {
    expect(regionHolidays(2026, '').size).toBe(0);
    expect(deadlineCalc('2026-12-23', r(3, 'days', { businessDays: true }), 'none').date).toBe('2026-12-28');
    expect(regionHolidays(2026, 'DE').has('2026-10-31')).toBe(false);
    expect(regionHolidays(2026, 'DE-BY').get('2026-06-04')).toBe('Fronleichnam');
    expect([2026, 2027, 2028].map((y) => [...regionHolidays(y, 'DE-SN')].find(([, n]) => n === 'Buß- und Bettag')![0])).toEqual(['2026-11-18', '2027-11-17', '2028-11-22']);
  });
});
