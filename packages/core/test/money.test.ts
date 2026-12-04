import { describe, expect, it } from 'vitest';
import { normalizeMerchant, parseAmount, parseMoneyLine, weekOf } from '../src/money.ts';

describe('суммы (5.7)', () => {
  it.each([
    ['4.50', 450], ['4,50', 450], ['12,9', 1290], ['820', 82000], ['1.234,56', 123456], ['1,234.56', 123456], ['1.234', 123400],
    ['-12,90', -1290], ['4,50€', 450], ['€4.50', 450], ['0,05', 5], ['20 €', 2000],
  ])('%s → %i', (s, c) => expect(parseAmount(s)).toBe(c));
  it.each(['abc', '4.', '4..5', ''])('%s → null', (s) => expect(parseAmount(s)).toBeNull());
});

describe('быстрый ввод трат', () => {
  const TAGS = ['girlfriend', 'friends', 'solo', 'bills', 'groceries'];
  it.each([
    ['кофе 4.50', 450, 'кофе', []],
    ['-12,90 REWE', 1290, 'REWE', []],
    ['4,50€ Kaffee #friends', 450, 'Kaffee', ['friends']],
    ['Miete 820 #bills', 82000, 'Miete', ['bills']],
    ['20 € Geschenk für Anna', 2000, 'Geschenk für Anna', []],
    ['coffee 3.20 #solo', 320, 'coffee', ['solo']],
    ['Lidl 23,40', 2340, 'Lidl', []],
    ['обед 12.50 #girlfriend', 1250, 'обед', ['girlfriend']],
    ['+15,00 Rückgabe Zara', -1500, 'Rückgabe Zara', []],
    ['Bolt 7,80', 780, 'Bolt', []],
    ['Döner 6,50', 650, 'Döner', []],
    ['taxi 25 EUR', 2500, 'taxi', []],
    ['Netflix 13,99 #bills', 1399, 'Netflix', ['bills']],
    ['Edeka 1.234,56', 123456, 'Edeka', []],
    ['продукты 34,20 #groceries', 3420, 'продукты', ['groceries']],
    ['Apotheke 8,95', 895, 'Apotheke', []],
    ['€9.99 Spotify', 999, 'Spotify', []],
    ['Kino 11,50 #friends', 1150, 'Kino', ['friends']],
    ['Bäcker 2,40', 240, 'Bäcker', []],
    ['HVV 49 € Deutschlandticket', 4900, 'HVV Deutschlandticket', []],
  ])('%s', (s, cents, text, tags) => expect(parseMoneyLine(s, TAGS)).toEqual({ amountCents: cents, text, hashtags: tags }));

  it.each(['call bank tomorrow 10:00', 'dentist 12.10', 'buy 2 milk', 'Abgabe 3.11 !high', 'Zahnarzt Do 10:30-11:15', 'read chapter 5'])('%s — не трата', (s) => expect(parseMoneyLine(s, TAGS)).toBeNull());
});

describe('магазин и неделя', () => {
  it('нормализация', () => {
    expect(normalizeMerchant('REWE Markt GmbH Berlin 123')).toBe('rewe');
    expect(normalizeMerchant('Lidl Dienstleistung GmbH & Co. KG')).toBe('lidl');
    expect(normalizeMerchant('  Café Müller ')).toBe('cafe');
  });
  it('неделя с понедельника и с воскресенья', () => {
    expect(weekOf('2026-10-11')).toEqual({ from: '2026-10-05', to: '2026-10-11' }); // вс → неделя пн 5.10
    expect(weekOf('2026-10-12')).toEqual({ from: '2026-10-12', to: '2026-10-18' });
    expect(weekOf('2026-10-11', 7)).toEqual({ from: '2026-10-11', to: '2026-10-17' });
  });
});
