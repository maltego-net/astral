// Money v2: N26 / Wise / Monobank PDF statements, as pdftotext -raw prints them. Made-up people, numbers and IBANs.
import { describe, expect, it } from 'vitest';
import { normalizeMerchant, toInstant } from '@kityz/core';
import { openDb } from '../src/db.ts';
import { moneyService } from '../src/money/service.ts';
import { parseMonoPdf, parseN26Pdf, parseStatement, parseWisePdf } from '../src/money/pdf.ts';

const N26 = `MAX MUSTER
Musterweg 1, 12345 Musterstadt
IBAN: DE00100110010000000000 • BIC: TESTDEFFXXX
Erstellt am
05.10.2026
Nr. 09/2026
1 / 2
Beschreibung Verbuchungsdatum Betrag
REWE Berlin
Mastercard • Lebensmittel
Wertstellung 01.09.2026
01.09.2026 -12,50
Landlord Person
Belastungen
IBAN: DE00100110010000000001 • BIC: TESTDEFFXXX
Miete
Wertstellung 02.09.2026
02.09.2026 -820,00€
Kontoauszug Nr. 09/2026
01.09.2026 bis 30.09.2026
MAX MUSTER
Musterweg 1, 12345 Musterstadt
IBAN: DE00100110010000000000 • BIC: TESTDEFFXXX
Erstellt am
05.10.2026
Nr. 09/2026
2 / 2
Beschreibung Verbuchungsdatum Betrag
Employer GmbH
Gutschriften
IBAN: DE00100110010000000002 • BIC: HASPDEHHXXX
LOHN / GEHALT 09/26
Wertstellung 24.09.2026
24.09.2026 +1.500,00
An Instant Savings
Income Sorter moved 5%
Wertstellung 24.09.2026
24.09.2026 -75,00
Beschreibung
Dein alter Kontostand +100,00
Ausgehende Transaktionen -907,50
Einkommende Transaktionen +1.500,00
Dein neuer Kontostand +692,50`;

const WISE = `Wise Europe SA
EUR statement
Description Incoming Outgoing Amount
Sent money to Max Muster -10.00 5.00
26 October 2026 | Transaction: TRANSFER-1
0.1 units sold at 100.00 EUR/unit on 26 October 2026 | Asset 1
Card transaction of 2,056.10 UAH issued by Flix
Munchen
-41.18 15.00
23 October 2026 | Card ending in 0000 | Max Muster | Transaction: CARD-2
Received money from Some Shop GmbH with reference Order -
12345/abc
56.18 56.18
19 October 2026 | Transaction: TRANSFER-3 | Reference: Order - 12345/abc-
def
Interest or Stocks turned on 0.00 0.00
12 October 2026 | Transaction: BALANCE_INVESTMENTS-4
ref:abc 1 / 1`;

const MONO = `UNIVERSAL BANK JSC
Cash flow on the card from 10.11.2026.
Balance
10.11.2026
02:05:21
White card 4829 -115.00 -115.00 UAH — 0.00 0.00 885.00
05.11.2026
15:07:06
Products and
supermarkets
5411 -304.07 -5.87 EUR 51.80 0.00 0.00 1 000.00
01.11.2026
15:31:43
Card top-up 6012 1 000.00 1 000.00 UAH — 0.00 0.00 1 304.07`;

describe('PDF statements (Money v2)', () => {
  it('N26: page headers dropped, IBANs not kept, balance adds up, spaces are own', () => {
    const s = parseN26Pdf(N26);
    expect(s.rows.map((r) => [r.date, r.payee, r.eurCents])).toEqual([
      ['2026-09-01', 'REWE Berlin', -1250], ['2026-09-02', 'Landlord Person', -82000], ['2026-09-24', 'Employer GmbH', 150000], ['2026-09-24', 'An Instant Savings', -7500],
    ]);
    expect(s.rows[0]).toMatchObject({ hint: 'groceries', type: 'Mastercard • Lebensmittel' });
    expect(s.rows[3]!.own).toBe(true);
    expect(s.mismatches).toBe(0);
    expect(JSON.stringify(s.rows)).not.toMatch(/DE0010011001|Musterweg/);
    expect(parseN26Pdf(N26.replace('+692,50', '+700,00')).mismatches).toBe(1);
  });
  it('Wise: wrapped lines, foreign card payment, zero rows skipped, transaction id as the key', () => {
    const s = parseWisePdf(WISE);
    expect(s.rows.map((r) => [r.date, r.type, r.payee, r.eurCents, r.origCurrency])).toEqual([
      ['2026-10-26', 'Sent money', 'Max Muster', -1000, 'EUR'], ['2026-10-23', 'Card', 'Flix Munchen', -4118, 'UAH'], ['2026-10-19', 'Received money', 'Some Shop GmbH', 5618, 'EUR'],
    ]);
    expect(s.rows[1]!.origCents).toBe(-205610);
    expect(s.mismatches).toBe(0);
  });
  it('Monobank: EUR purchases keep the euro amount, UAH needs a rate, top-up is own, MCC gives a hint', () => {
    const s = parseMonoPdf(MONO);
    expect(s.rows.map((r) => [r.date, r.payee, r.eurCents, r.origCents, r.origCurrency])).toEqual([
      ['2026-11-10', 'White card', null, -11500, 'UAH'], ['2026-11-05', 'Products and supermarkets', -587, -587, 'EUR'], ['2026-11-01', 'Card top-up', null, 100000, 'UAH'],
    ]);
    expect(s.rows[1]!.hint).toBe('groceries');
    expect(s.rows[2]!.own).toBe(true);
    expect(s.mismatches).toBe(0);
  });
  it('bank is detected from the text; anything else is a clear error', () => {
    expect(parseStatement(N26).bank).toBe('n26');
    expect(parseStatement(WISE).bank).toBe('wise');
    expect(parseStatement(MONO).bank).toBe('mono');
    expect(() => parseStatement('Sparkasse Kontoauszug')).toThrow(/N26, Wise and Monobank/);
  });
  it('import: UAH at the NBU rate of the day, account kept, own transfer is savings, second import skipped', async () => {
    const db = openDb(':memory:');
    const s = moneyService({
      db, store: null, tz: () => 'Europe/Berlin', notify: () => {}, broadcast: () => {}, now: () => toInstant({ date: '2026-11-10', time: '12:00' }, 'Europe/Berlin'),
      fx: async () => new Map([['2026-10-31', 50], ['2026-11-10', 46]]),
    });
    const r = await s.importStatement(parseMonoPdf(MONO), 'mono');
    expect(r.rows.map((e) => [e.merchant, e.amountEurCents, e.amountCents, e.currency, e.account, e.category])).toEqual([
      ['White card', 250, 11500, 'UAH', 'mono', 'gifts_transfers'], ['Products and supermarkets', 587, 587, 'EUR', 'mono', 'groceries'], ['Card top-up', -2000, -100000, 'UAH', 'mono', 'savings'],
    ]);
    expect((await s.importStatement(parseMonoPdf(MONO), 'mono')).skipped).toBe(3);
  });
});

describe('rules and own transfers (Money v2)', () => {
  it('a rule decides own or not; money out never lands in Income; own transfers are not income', async () => {
    const db = openDb(':memory:');
    const s = moneyService({ db, store: null, tz: () => 'Europe/Berlin', notify: () => {}, broadcast: () => {}, now: () => toInstant({ date: '2026-10-01', time: '12:00' }, 'Europe/Berlin') });
    db.money.setRule(normalizeMerchant('An Instant Savings'), 'savings', null, 'me'); // learned earlier from an own transfer
    db.money.setRule(normalizeMerchant('Landlord Person'), 'income', null, 'me'); // he once paid me back
    const r = s.addImport(parseN26Pdf(N26), 'n26', new Map());
    const by = Object.fromEntries(r.rows.map((e) => [e.merchant, e.category]));
    expect(by).toMatchObject({ 'An Instant Savings': 'savings', 'Landlord Person': 'other', 'Employer GmbH': 'income' });
    s.commit(r.importId, { rows: r.rows.map((e) => ({ id: e.id, accept: true })) });
    expect(s.month('2026-09')).toMatchObject({ income: 150000, spent: 1250 + 82000 });
  });
});

describe('month close (Money v2)', () => {
  it('compares with the 3 months before, counts statements per account, closes only when nothing waits', () => {
    const db = openDb(':memory:');
    const s = moneyService({ db, store: null, tz: () => 'Europe/Berlin', notify: () => {}, broadcast: () => {}, now: () => toInstant({ date: '2026-11-02', time: '12:00' }, 'Europe/Berlin') });
    const add = (date: string, eur: number, category: string, status: 'accepted' | 'draft' = 'accepted', account = 'n26') =>
      db.money.add({ date, amountCents: eur * 100, amountEurCents: eur * 100, direction: eur < 0 ? 'in' : 'out', merchant: 'Shop', category, tag: null, space: eur < 0 ? 'income' : 'weekly', account, source: 'csv', status, createdBy: 'me' });
    for (const ym of ['2026-07', '2026-08', '2026-09']) add(`${ym}-10`, 30, 'groceries');
    add('2026-10-05', 90, 'groceries');
    add('2026-10-06', 20, 'restaurants_coffee', 'accepted', 'wise');
    add('2026-10-25', -1000, 'income');
    const m = s.month('2026-10');
    expect(m).toMatchObject({ spent: 11000, income: 100000, avg3: { spent: 3000, byCategory: { groceries: 3000 } }, accounts: { n26: 2, wise: 1 }, byAccount: { n26: 9000, wise: 2000 } });
    expect(m.history).toHaveLength(12);
    expect(m.history.at(-1)).toMatchObject({ ym: '2026-10', spent: 11000, income: 100000, byAccount: { n26: 9000, wise: 2000 } });
    add('2026-10-30', 5, 'other', 'draft');
    expect(() => s.close('2026-10')).toThrow(/1 entries of 2026-10 still wait/);
  });
});
