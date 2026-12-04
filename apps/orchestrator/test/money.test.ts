import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toInstant } from '@kityz/core';
import { openDb } from '../src/db.ts';
import { loadZones } from '../src/personas.ts';
import { vaultStore } from '../src/vault/store.ts';
import { MONEY_LOG, moneyService } from '../src/money/service.ts';
import { parseN26 } from '../src/money/csv.ts';
import { FALLBACK_TEMPLATE, fillReview } from '../src/money/review.ts';
import { renderTemplate, dateParts } from '@kityz/core';

const TZ = 'Europe/Berlin';
const REPO = path.resolve(import.meta.dirname, '../../..');
const EN = `"Date","Payee","Account number","Transaction type","Payment reference","Amount (EUR)","Amount (Foreign Currency)","Type Foreign Currency","Exchange Rate"
"2026-10-06","REWE Markt GmbH","","MasterCard Payment","","-23.4","","",""
"2026-10-06","Cafe Fuchs","","MasterCard Payment","","-4.5","","",""
"2026-10-06","Cafe Fuchs","","MasterCard Payment","","-4.5","","",""
"2026-10-07","Max Muster","DE89370400440532013000","Outgoing Transfer","Miete Oktober IBAN DE89370400440532013000","-820.0","","",""
"2026-10-07","Savings","","Space transfer","","-100.0","","",""
"2026-10-01","Arbeitgeber GmbH","DE89370400440532013000","Income","Gehalt","2500.0","","",""`;
const DE = `Datum;Empfänger;Kontonummer;Transaktionstyp;Verwendungszweck;Betrag (EUR)
06.10.2026;Lidl Dienstleistung;;MasterCard Zahlung;;-12.9`;

function setup() {
  const db = openDb(':memory:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-money-'));
  let now = toInstant({ date: '2026-10-08', time: '12:00' }, TZ);
  const store = vaultStore({ root: dir, db, zones: loadZones(REPO), tz: () => TZ, broadcast: () => {}, now: () => now });
  const pushes: string[] = [];
  const s = moneyService({ db, store, tz: () => TZ, notify: (m) => void pushes.push(m.body), broadcast: () => {}, now: () => now });
  const log = () => (fs.existsSync(path.join(dir, MONEY_LOG)) ? fs.readFileSync(path.join(dir, MONEY_LOG), 'utf8') : '');
  return { db, s, pushes, log, setNow: (d: string, t: string) => (now = toInstant({ date: d, time: t }, TZ)) };
}

describe('выписка N26 (5.7)', () => {
  it('EN и DE, номера счетов не сохраняются, одинаковые строки — разные', () => {
    const rows = parseN26(EN);
    expect(rows.map((r) => r.amountCents)).toEqual([-2340, -450, -450, -82000, -10000, 250000]);
    expect(rows[1]!.hash).not.toBe(rows[2]!.hash);
    expect(JSON.stringify(rows)).not.toContain('370400440532');
    expect(parseN26(DE)[0]).toMatchObject({ date: '2026-10-06', payee: 'Lidl Dienstleistung', amountCents: -1290 });
  });
  it('неизвестный формат и больше 2000 строк — понятная ошибка', () => {
    expect(() => parseN26('a,b,c\n1,2,3')).toThrow(/found columns “a”, “b”, “c”/);
    expect(() => parseN26(`Date,Payee,Amount (EUR)\n${'2026-10-01,X,-1\n'.repeat(2001)}`)).toThrow(/2001 rows/);
  });
  it('импорт: свои spaces и доход — не траты, повтор пропускается, чек сопоставлен, одна строка лога', () => {
    const { s, log } = setup();
    const receipt = s.quick('REWE 23,40')!; // чек уже в учёте
    const first = s.importCsv(EN, 'N26 2026-10');
    expect(first.rows.find((r) => r.merchant === 'Savings')).toMatchObject({ category: 'savings', flags: ['own'] });
    expect(first.rows.find((r) => r.merchant.startsWith('Arbeitgeber'))).toMatchObject({ category: 'income', direction: 'in' });
    expect(first.rows.find((r) => r.merchant.startsWith('REWE'))).toMatchObject({ linkedEntryId: receipt.id, flags: ['matched'] });
    expect(s.importCsv(EN, 'again').rows).toHaveLength(0);
    s.commit(first.importId, { rows: first.rows.map((r) => ({ id: r.id, accept: true })) });
    expect(s.list({ status: 'linked' })).toHaveLength(1);
    const lines = log().trim().split('\n');
    expect(lines.at(-1)).toMatch(/^- 2026-10-08 12:00 · import · 5 rows, 829\.00 € — N26 2026-10 · src:bob$/);
    expect(s.week('2026-10-08').spent).toBe(2340 + 450 + 450); // аренда — bills, не неделя
  });
});

describe('учёт и неделя', () => {
  it('быстрый ввод: сразу в учёте, строка лога src:me; старые байты лога не меняются', () => {
    const { s, log } = setup();
    s.quick('кофе 4.50 #friends');
    const before = log();
    s.quick('Lidl 12,90');
    expect(log().startsWith(before)).toBe(true);
    expect(before).toBe('- 2026-10-08 12:00 · spend · 4.50 € restaurants_coffee — кофе (friends) · src:me\n');
  });
  it('правка категории учит правило; следующий раз правило важнее Acc', () => {
    const { s } = setup();
    const r = s.propose({ agent: 'acc' }, { entries: [{ date: '2026-10-07', amount: '23,40', merchant: 'Budni Filiale 12', category: 'groceries' }] });
    const id = r.match(/(m_\w+)/)![1]!;
    s.accept(id, { category: 'misc_small', tag: 'solo' });
    s.propose({ agent: 'acc' }, { entries: [{ date: '2026-10-08', amount: 5, merchant: 'BUDNI GmbH', category: 'groceries' }] });
    expect(s.drafts()[0]).toMatchObject({ category: 'misc_small', tag: 'solo' });
  });
  it('флаги предложений: сумма, дата, позиции ≠ итог, неизвестная категория', () => {
    const { s } = setup();
    s.propose({ agent: 'acc' }, { entries: [{ date: '2027-01-01', amount: 20000, merchant: 'X', category: 'nope', items: [{ label: 'a', amount: 1 }], receiptTotal: 5 }] });
    expect(s.drafts()[0]!.flags.sort()).toEqual(['category', 'check', 'date', 'items']);
  });
  it('пуши 80 % и 100 % — раз в день на категорию; дайджест брифа без сумм', () => {
    const { db, s, pushes } = setup();
    const c = db.money.category('restaurants_coffee')!;
    db.money.putCategory({ ...c, weeklyLimitCents: 3000 });
    s.quick('кофе 24,00');
    s.quick('кофе 1,00');
    s.quick('кофе 6,00');
    s.quick('кофе 1,00');
    expect(pushes).toEqual(['Restaurants & coffee: 24,00 € / 30,00 € this week', 'Restaurants & coffee: 31,00 € / 30,00 € this week', 'This week: 31,00 € / 30,00 €. Stop non-essential spending until 11.10.']);
    const b = s.brief('2026-10-08')!;
    expect(b.line).toContain('32,00 € / 30,00 €');
    expect(b.digest).toBe('Money: 1 category over the weekly limit.');
    expect(b.digest).not.toMatch(/\d+[.,]\d{2}|€/);
  });
});

describe('черновик месяца', () => {
  it('факты заполнены, мои разделы пусты, проверяемое — (HomeCrew), ссылка на прошлый месяц', () => {
    const rendered = renderTemplate(FALLBACK_TEMPLATE, { title: '', now: dateParts('2027-01-01') });
    const out = fillReview(rendered, { ym: '2027-01', spent: 12345, income: 0, byCategory: { groceries: 12345 }, byTag: { solo: 500 }, overruns: [{ week: '2027-01-04', category: 'Groceries', spent: 9000, limit: 8000 }], caps: [] }, (id) => id);
    expect(out).toContain('Previous: [[2026-12 Finance Review]]');
    expect(out).toMatch(/## Numbers from Excel\n_From HomeCrew .* spent 123\.45 €\._\n\n## Overruns this month\n- Week of 04\.01: Groceries 90\.00 € \/ 80\.00 € \(HomeCrew\)/);
    expect(out).toMatch(/## What went well\n\n## One change next month\n\n## Most pointless expense\n\n/);
    expect(out).toContain('- solo: 5.00 € (HomeCrew)');
    expect(out).toContain('- [ ] Stayed within the weekly limit (HomeCrew)');
    expect(out).toContain('- [ ] Split the money on payday\n');
  });
});
