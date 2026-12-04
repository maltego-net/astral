// Выписка N26 (5.7): ручной CSV-экспорт, EN и DE, старый и новый формат. Без модели: колонки по словарю,
// номера счетов не сохраняются вовсе, переводы между своими spaces — не траты.
import { createHash } from 'node:crypto';
import { parseAmount } from '@kityz/core';
import { maskText } from '../legal/mask.ts';
import type { StatementRow } from './pdf.ts';

export const CSV_MAX_BYTES = 2 * 1024 * 1024;
export const CSV_MAX_ROWS = 2_000;
const fail = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

/** CSV с кавычками («"a, b"», «""»), CRLF, BOM; разделитель , или ; — по заголовку. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const head = src.slice(0, src.search(/\r?\n|$/));
  const sep = (head.match(/;/g)?.length ?? 0) > (head.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (q) {
      if (c === '"' && src[i + 1] === '"') (cell += '"', i++);
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) (row.push(cell), (cell = ''));
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((x) => x.trim())) rows.push(row);
      (row = []), (cell = '');
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

const COLS = {
  date: ['date', 'datum', 'booking date', 'buchungsdatum', 'value date', 'wertstellung'],
  payee: ['payee', 'empfänger', 'empfanger', 'partner name', 'name'],
  type: ['transaction type', 'transaktionstyp', 'type', 'typ'],
  reference: ['payment reference', 'verwendungszweck', 'reference'],
  amount: ['amount (eur)', 'betrag (eur)', 'amount', 'betrag'],
  foreign: ['amount (foreign currency)', 'betrag (fremdwährung)', 'original amount'],
  currency: ['type foreign currency', 'fremdwährung', 'original currency'],
  account: ['account name', 'kontoname'],
} as const;

export interface CsvRow {
  date: string;
  payee: string;
  type: string;
  /** Назначение с замаскированными номерами. */
  reference: string;
  /** Как в выписке: < 0 — списание. */
  amountCents: number;
  currency: string | null;
  foreignCents: number | null;
  /** Новый формат N26: имя space/счёта. */
  account: string;
  hash: string;
}

/** «06.10.2026» / «2026-10-06» → ISO. */
const isoDate = (s: string): string | null => {
  const t = s.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(t);
  return m ? `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}` : null;
};

/** Строки выписки; неизвестный формат — ошибка со списком найденных колонок. */
export function parseN26(text: string): CsvRow[] {
  if (Buffer.byteLength(text, 'utf8') > CSV_MAX_BYTES) throw fail('The statement is larger than 2 MB: export a shorter period');
  const [header, ...rows] = parseCsv(text);
  if (!header) throw fail('The file is empty');
  const names = header.map((h) => h.trim().toLowerCase());
  const at = (k: keyof typeof COLS) => names.findIndex((n) => (COLS[k] as readonly string[]).includes(n));
  const idx = Object.fromEntries((Object.keys(COLS) as (keyof typeof COLS)[]).map((k) => [k, at(k)])) as Record<keyof typeof COLS, number>;
  if (idx.date < 0 || idx.amount < 0 || idx.payee < 0) throw fail(`Not an N26 statement: found columns ${header.map((h) => `“${h.trim()}”`).join(', ')}; need Date, Payee and Amount (EUR)`);
  if (rows.length > CSV_MAX_ROWS) throw fail(`The statement has ${rows.length} rows; at most ${CSV_MAX_ROWS} per import`);
  const seen = new Map<string, number>();
  return rows.map((r, i) => {
    const get = (k: keyof typeof COLS) => (idx[k] >= 0 ? (r[idx[k]] ?? '').trim() : '');
    const date = isoDate(get('date'));
    const amountCents = parseAmount(get('amount'));
    if (!date || amountCents === null) throw fail(`Row ${i + 2}: cannot read the date or amount (“${get('date')}”, “${get('amount')}”)`);
    const payee = get('payee');
    const reference = maskText(get('reference')).text;
    // одинаковые строки в один день (два кофе) — разные: в хеш входит номер повтора
    const base = [date, payee.toLowerCase(), amountCents, reference.toLowerCase()].join('|');
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const foreign = get('foreign') ? parseAmount(get('foreign')) : null;
    return {
      date, payee: maskText(payee).text, type: get('type'), reference, amountCents,
      currency: get('currency') || null, foreignCents: foreign, account: get('account'),
      hash: createHash('sha256').update(`${base}|${n}`).digest('hex'),
    };
  });
}

/** Перевод между своими spaces / на своё имя — не трата. */
export function ownTransfer(r: { payee: string; type: string }, ownNames: readonly string[]): boolean {
  const p = r.payee.toLowerCase();
  return /\bspace\b/i.test(r.type) || /\bspace\b/i.test(r.payee) || ownNames.some((n) => n.trim() && p === n.trim().toLowerCase());
}

/** CSV row → the common statement row: EUR as booked, the foreign amount (if any) as the original. */
export const fromCsv = (r: CsvRow): StatementRow => ({
  date: r.date, payee: r.payee, type: r.type, reference: r.reference, eurCents: r.amountCents, hash: r.hash,
  ...(r.currency && r.currency !== 'EUR' && r.foreignCents !== null
    ? { origCents: Math.sign(r.amountCents) * Math.abs(r.foreignCents), origCurrency: r.currency }
    : { origCents: r.amountCents, origCurrency: 'EUR' }),
});
