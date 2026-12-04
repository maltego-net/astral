// Деньги (5.7): целые центы, разбор сумм «4.50», «12,90», «1.234,56 €», быстрый ввод «кофе 4.50 #friends», нормализация магазина.
// Конкретных сумм и лимитов здесь нет — они в БД.
import { addDays } from './recurrence.ts';

export const MONEY_TAGS = ['girlfriend', 'friends', 'solo'] as const;
export const SPACES = ['weekly', 'bills', 'gifts', 'buffer', 'income', 'savings'] as const;
export type Space = (typeof SPACES)[number];

/** «4.50» / «4,50» / «1.234,56» / «1,234.56» / «820» / «-12,90€» → центы (знак сохраняется); не сумма → null. */
export function parseAmount(input: string): number | null {
  let s = input.trim().replace(/\s/g, '').replace(/€/g, '').replace(/eur$/i, '');
  const sign = s.startsWith('-') ? -1 : 1;
  s = s.replace(/^[-+]/, '');
  if (!/^\d[\d.,]*$/.test(s) || /[.,]{2}|[.,]$/.test(s)) return null;
  const lastDot = s.lastIndexOf('.'), lastComma = s.lastIndexOf(',');
  let int = s, frac = '';
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = Math.max(lastDot, lastComma);
    int = s.slice(0, dec).replace(/[.,]/g, '');
    frac = s.slice(dec + 1);
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? '.' : ',';
    const parts = s.split(sep);
    // один разделитель и ровно 3 цифры после — тысячи («1.234»), иначе десятичный
    if (parts.length > 2 || parts.at(-1)!.length === 3) int = parts.join('');
    else [int, frac] = [parts[0]!, parts[1]!];
  }
  if (frac.length > 2) return null;
  return sign * (Number(int) * 100 + Number(frac.padEnd(2, '0') || 0));
}

/** 2340 → «23,40 €» (как в немецких чеках). */
export const formatEur = (cents: number) => `${(cents / 100).toFixed(2).replace('.', ',')} €`;
/** 2340 → «23.40 €» — для Money Log. */
export const logEur = (cents: number) => `${(cents / 100).toFixed(2)} €`;

const LEGAL_FORMS = new Set(['gmbh', 'mbh', 'ag', 'kg', 'ohg', 'se', 'co', 'ek', 'e', 'k', 'ug', 'ltd', 'inc', 'markt', 'filiale', 'sagt', 'danke', 'der', 'die', 'das', 'the', 'bei', 'zum', 'zur', 'von']);
/**
 * Магазин → ключ правила: нижний регистр, без юр. форм, филиалов, номеров. «REWE Markt GmbH Berlin 123» → «rewe».
 * ponytail: первое значимое слово — «Deutsche Bahn» станет «deutsche»; правила всё равно учатся, т. к. ключ стабилен.
 */
export function normalizeMerchant(s: string): string {
  const words = s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 2 && !LEGAL_FORMS.has(w));
  return words[0] ?? '';
}

/** «12.10» и «1,5» могут быть датой: день ≤ 31 и месяц ≤ 12 после разделителя. */
const dateLike = (t: string) => {
  const m = /^(\d{1,2})[.,](\d{1,2})\.?$/.exec(t);
  return !!m && Number(m[1]) >= 1 && Number(m[1]) <= 31 && Number(m[2]) >= 1 && Number(m[2]) <= 12;
};

export interface MoneyLine {
  /** > 0 трата, < 0 возврат («+12,90»). */
  amountCents: number;
  /** Что купил / где, без суммы и тегов. */
  text: string;
  /** #теги из строки. */
  hashtags: string[];
}

/**
 * Строка быстрого ввода — это трата? «кофе 4.50», «-12,90 REWE», «4,50€ Kaffee #friends», «Miete 820 #bills», «20 € Geschenk».
 * Деньги: есть € / EUR, или минус, или сумма с копейками (не похожая на дату), или целое число с #тегом из moneyTags.
 * Время («10:00») — не сумма. Нет признаков — null (это todo).
 */
export function parseMoneyLine(text: string, moneyTags: readonly string[] = []): MoneyLine | null {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const hashtags = tokens.filter((t) => /^#[\p{L}\d_-]+$/u.test(t)).map((t) => t.slice(1).toLowerCase());
  const euro = /€|\beur\b/i.test(text);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.includes(':') || t.startsWith('#')) continue;
    const next = tokens[i + 1]?.toLowerCase();
    const withSign = /^[-+]?€?\d/.test(t);
    if (!withSign) continue;
    const cents = parseAmount(t);
    if (cents === null || cents === 0) continue;
    const signed = /^[-+]/.test(t);
    const decimals = /[.,]\d{1,2}€?$/.test(t) && !dateLike(t.replace(/€$/, ''));
    const tagged = hashtags.some((h) => moneyTags.includes(h));
    const near = euro && (/€|eur/i.test(t) || next === '€' || next === 'eur' || tokens[i - 1] === '€');
    if (!(near || signed || decimals || (tagged && /^\d+$/.test(t)) || (euro && tokens.filter((x) => /^\d/.test(x)).length === 1))) continue;
    const rest = tokens.filter((x, j) => j !== i && !(j === i + 1 && (x === '€' || x.toLowerCase() === 'eur')) && !(j === i - 1 && x === '€') && !x.startsWith('#'));
    return { amountCents: t.startsWith('+') ? -Math.abs(cents) : Math.abs(cents), text: rest.join(' ').trim(), hashtags };
  }
  return null;
}

/** Неделя, в которую попадает дата: weekStart 1 = понедельник … 7 = воскресенье. */
export function weekOf(date: string, weekStart = 1): { from: string; to: string } {
  const wd = new Date(`${date}T12:00:00Z`).getUTCDay() || 7; // 1..7
  const back = (wd - weekStart + 7) % 7;
  const from = addDays(date, -back);
  return { from, to: addDays(from, 6) };
}
