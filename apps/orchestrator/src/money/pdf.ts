// Statements in PDF (Money v2): text via pdftotext -raw, then a parser per bank. No model: rows are checked
// against the bank's own running balance, a mismatch is reported, not hidden. Account numbers are not kept.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { maskText } from '../legal/mask.ts';

export const PDF_MAX_BYTES = 3 * 1024 * 1024;
const fail = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

export type Bank = 'n26' | 'wise' | 'mono';

/** One statement line, signs as in the statement: < 0 money out. */
export interface StatementRow {
  date: string;
  payee: string;
  type: string;
  reference: string;
  /** Amount in EUR; null when the bank booked it in another currency (UAH) and it needs the NBU rate. */
  eurCents: number | null;
  origCents: number;
  origCurrency: string;
  hash: string;
  /** Category from the bank itself (N26 category, Monobank MCC), used only when our rules know nothing. */
  hint?: string;
  /** Movement between my own accounts or spaces: not spending, not income. */
  own?: boolean;
}

export interface Statement {
  bank: Bank;
  rows: StatementRow[];
  /** Running balance check: how many rows disagree with the bank's balance. */
  mismatches: number;
}

export async function pdfText(pdf: Buffer): Promise<string> {
  if (pdf.length > PDF_MAX_BYTES) throw fail('The PDF is larger than 3 MB: export a shorter period');
  // Monobank signs its statements: the PDF sits inside a PKCS#7 envelope, so look for it instead of expecting it first
  const at = pdf.indexOf('%PDF-');
  const end = pdf.lastIndexOf('%%EOF');
  if (at < 0 || end < at) throw fail('Not a PDF file');
  pdf = pdf.subarray(at, end + 5);
  const dir = await mkdtemp(join(tmpdir(), 'kityz-pdf-'));
  try {
    await writeFile(join(dir, 's.pdf'), pdf);
    const { stdout } = await promisify(execFile)('pdftotext', ['-raw', '-enc', 'UTF-8', join(dir, 's.pdf'), '-'], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw Object.assign(new Error('pdftotext is not installed on the server (apt install poppler-utils)'), { statusCode: 500 });
    throw fail('Cannot read this PDF');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function parseStatement(text: string): Statement {
  if (/NTSBDEB1|Kontoauszug Nr\./.test(text)) return parseN26Pdf(text);
  if (/Wise Europe SA|TRWIBEB1/.test(text) && /Description Incoming Outgoing Amount/.test(text)) return parseWisePdf(text);
  if (/UNIVERSAL BANK|monobank/i.test(text) && /Cash flow on the card/.test(text)) return parseMonoPdf(text);
  throw fail('Unknown statement: N26, Wise and Monobank PDFs are supported');
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const dmy = (s: string) => s.replace(/^(\d\d)\.(\d\d)\.(\d{4})$/, '$3-$2-$1');
/** "1.161,38" / "-55,99" → cents */
const deCents = (s: string) => Math.round(Number(s.replace(/[€\s.]/g, '').replace(',', '.')) * 100);
/** "2,056.10" / "1 000.00" → cents */
const enCents = (s: string) => Math.round(Number(s.replace(/[,\s]/g, '')) * 100);
const clean = (s: string) => maskText(s.replace(/\s+/g, ' ').trim()).text;
/** Same line twice on one day (two coffees) are different rows: the repeat number goes into the hash. */
const counter = () => {
  const seen = new Map<string, number>();
  return (base: string) => {
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return sha(`${base}|${n}`);
  };
};

const N26_HINT: Record<string, string> = {
  Lebensmittel: 'groceries', 'Bars & Restaurants': 'restaurants_coffee', Auto: 'transport_extra', Transport: 'transport_extra',
  'Gesundheit & Drogerien': 'misc_small', 'Medien & Telekom': 'bills', 'Wohnen & Energie': 'bills',
  Shopping: 'shopping', Bildung: 'education', Freizeit: 'leisure',
};

export function parseN26Pdf(text: string): Statement {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const start = lines.findIndex((l) => /^Beschreibung Verbuchungsdatum Betrag$/.test(l));
  if (start < 0) throw fail('N26 PDF: no transaction table found');
  // the first page header (name, address, IBAN, dates) repeats on every page: drop those exact lines
  const header = new Set(lines.slice(0, start));
  const isHeader = (l: string) =>
    header.has(l) || /^(Kontoauszug|Zusammenfassung) Nr\./.test(l) || /^\d\d\.\d\d\.\d{4} bis \d\d\.\d\d\.\d{4}$/.test(l) || /^Nr\. \d\d\/\d{4}$/.test(l) ||
    /^\d+ \/ \d+$/.test(l) || /^Beschreibung( Verbuchungsdatum Betrag)?$/.test(l) || l === 'Erstellt am';
  const hash = counter();
  const rows: StatementRow[] = [];
  let block: string[] = [], opening: number | null = null, closing: number | null = null;
  for (const l of lines.slice(start + 1)) {
    const bal = /^Dein (alter|neuer) Kontostand ([+-][\d.]+,\d\d)€?$/.exec(l);
    if (bal) {
      if (bal[1] === 'alter') opening ??= deCents(bal[2]!);
      else closing ??= deCents(bal[2]!);
      continue;
    }
    if (opening !== null || isHeader(l)) continue;
    const end = /^(\d\d\.\d\d\.\d{4}) ([+-][\d.]+,\d\d)€?$/.exec(l);
    if (!end) {
      block.push(l);
      continue;
    }
    const [payee = '', second = ''] = block;
    const card = /^Mastercard • (.+)$/.exec(second);
    const type = card ? `Mastercard • ${card[1]}` : /^(Lastschriften|Gutschriften|Belastungen)$/.test(second) ? second : '';
    const details = block.slice(type ? 2 : 1).filter((x) => !/^Wertstellung /.test(x) && !/^IBAN: /.test(x));
    const cents = deCents(end[2]!);
    const date = dmy(end[1]!);
    rows.push({
      date, payee: clean(payee), type, reference: clean(details.join(' · ')), eurCents: cents, origCents: cents, origCurrency: 'EUR',
      hash: hash(['n26', date, payee.toLowerCase(), cents, details.join(' ').toLowerCase()].join('|')),
      ...(card && N26_HINT[card[1]!] && { hint: N26_HINT[card[1]!] }),
      ...(!type && /^(An|Von) /.test(payee) && { own: true }),
    });
    block = [];
  }
  const sum = rows.reduce((s, r) => s + r.origCents, 0);
  return { bank: 'n26', rows, mismatches: opening !== null && closing !== null && opening + sum !== closing ? 1 : 0 };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function parseWisePdf(text: string): Statement {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const start = lines.findIndex((l) => l === 'Description Incoming Outgoing Amount');
  const rows: (StatementRow & { balance: number })[] = [];
  let desc: string[] = [], pending: { desc: string; cents: number; balance: number } | null = null, tail = false;
  for (const l of lines.slice(start + 1)) {
    // a long "| Reference: …" wraps onto one more line: it belongs to the row just closed, not to the next one
    const wrapped = tail && !/units (sold|bought) at|^(Sent money|Received money|Card transaction)/.test(l);
    tail = false;
    if (wrapped) continue;
    const when = /^(\d{1,2}) (\w+) (\d{4}) \|(?:.*\|)? Transaction: (\S+)/.exec(l);
    if (when && pending) {
      const date = `${when[3]}-${String(MONTHS.indexOf(when[2]!) + 1).padStart(2, '0')}-${when[1]!.padStart(2, '0')}`;
      const d = pending.desc;
      tail = /\| Reference: /.test(l);
      if (!pending.cents) ((pending = null), (desc = [])); // "Interest or Stocks turned on 0.00"
      if (!pending) continue;
      const sent = /^Sent money to (.+)$/.exec(d), got = /^Received money from (.+?)( with reference.*)?$/.exec(d);
      const card = /^Card transaction of ([\d,]+\.\d\d) ([A-Z]{3}) issued by (.+)$/.exec(d);
      const foreign = card && card[2] !== 'EUR' ? { origCents: Math.sign(pending.cents) * enCents(card[1]!), origCurrency: card[2]! } : { origCents: pending.cents, origCurrency: 'EUR' };
      rows.push({
        date, payee: clean(sent?.[1] ?? got?.[1] ?? card?.[3] ?? d), type: sent ? 'Sent money' : got ? 'Received money' : card ? 'Card' : '',
        reference: '', eurCents: pending.cents, ...foreign, hash: sha(`wise|${when[4]}`), balance: pending.balance,
        ...(sent && { hint: 'gifts_transfers' }),
      });
      pending = null;
      desc = [];
      continue;
    }
    if (/units (sold|bought) at/.test(l) || /^ref:\S+ \d+ \/ \d+$/.test(l)) continue;
    const amt = /^(.*?) ?(-?[\d,]+\.\d\d) (-?[\d,]+\.\d\d)$/.exec(l);
    if (amt) {
      pending = { desc: [...desc, amt[1]!].filter(Boolean).join(' '), cents: enCents(amt[2]!), balance: enCents(amt[3]!) };
      desc = [];
    } else desc.push(l);
  }
  // newest first: the balance after a row minus its amount is the balance after the next (older) row
  const mismatches = rows.slice(0, -1).filter((r, i) => r.balance - r.eurCents! !== rows[i + 1]!.balance).length;
  if (start < 0 || !rows.length) throw fail('Wise PDF: no transactions found');
  return { bank: 'wise', rows: rows.map(({ balance: _, ...r }) => r), mismatches };
}

const MCC_HINT: [RegExp, string][] = [
  [/^(5411|5412|5422|5441|5451|5462|5499)$/, 'groceries'],
  [/^(5812|5813|5814)$/, 'restaurants_coffee'],
  [/^(4111|4121|4131)$/, 'transport_extra'],
  [/^(5912|8011|8021|8062|8099)$/, 'misc_small'],
  [/^4814$/, 'bills'],
  [/^(5541|5542)$/, 'transport_extra'],
  [/^(5611|5621|5631|5641|5651|5661|5691|5699)$/, 'shopping'],
  [/^(5815|5816|5817|5818|7832|7922|7991|7996|7997|7999)$/, 'leisure'],
  [/^(8211|8220|8241|8244|8249|8299)$/, 'education'],
  [/^4829$/, 'gifts_transfers'],
];
const AMT = String.raw`-?\d{1,3}(?: \d{3})*\.\d\d`;
const MONO_ROW = new RegExp(String.raw`^(.*?) ?(\d{4}) (${AMT}) (${AMT}) ([A-Z]{3}) (${AMT}|--|—) (${AMT}) (${AMT}) (${AMT})$`);

export function parseMonoPdf(text: string): Statement {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows: (StatementRow & { balance: number; card: number })[] = [];
  let at: { date: string; time: string } | null = null, desc: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^\d\d\.\d\d\.\d{4}$/.test(l) && /^\d\d:\d\d:\d\d$/.test(lines[i + 1] ?? '')) {
      (at = { date: dmy(l), time: lines[i + 1]! }), (desc = []), i++;
      continue;
    }
    const m = at && MONO_ROW.exec(l);
    if (!at || !m) {
      if (at) desc.push(l);
      continue;
    }
    const [, pre, mcc, card, op, cur] = m as unknown as string[];
    const payee = [...desc, pre].filter(Boolean).join(' ');
    const cardCents = enCents(card!), opCents = enCents(op!);
    rows.push({
      date: at.date, payee: clean(payee), type: `MCC ${mcc}`, reference: '',
      ...(cur === 'EUR' ? { eurCents: opCents, origCents: opCents, origCurrency: 'EUR' } : { eurCents: null, origCents: cardCents, origCurrency: 'UAH' }),
      hash: sha(`mono|${at.date} ${at.time}|${cardCents}|${m[9]}`),
      ...(MCC_HINT.find(([re]) => re.test(mcc!)) && { hint: MCC_HINT.find(([re]) => re.test(mcc!))![1] }),
      ...(/^Card top-up$/i.test(payee) && { own: true }),
      balance: enCents(m[9]!), card: cardCents,
    });
    at = null;
  }
  if (!rows.length) throw fail('Monobank PDF: no transactions found');
  const mismatches = rows.slice(0, -1).filter((r, i) => r.balance - r.card !== rows[i + 1]!.balance).length;
  return { bank: 'mono', rows: rows.map(({ balance: _, card: __, ...r }) => r), mismatches };
}
