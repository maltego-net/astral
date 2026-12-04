// Маскировка номеров в тексте документа до модели (5.6): IBAN, карты, Steuer-ID, Steuernummer, SV-Nummer, номер паспорта.
// Где есть контрольная сумма — проверяем её (меньше ложных срабатываний). Телефоны и email не трогаем: они нужны для понимания.
const DOT = '•';
const digits = (s: string) => s.replace(/\D/g, '');
const keepLast = (s: string, n: number) => DOT.repeat(Math.max(0, s.length - n)) + s.slice(-n);

export function ibanValid(s: string): boolean {
  const c = s.replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(c)) return false;
  const moved = (c.slice(4) + c.slice(0, 4)).replace(/[A-Z]/g, (ch) => String(ch.charCodeAt(0) - 55));
  let rest = 0;
  for (const ch of moved) rest = (rest * 10 + Number(ch)) % 97;
  return rest === 1;
}

export function luhnValid(s: string): boolean {
  const d = digits(s);
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let x = Number(d[d.length - 1 - i]);
    if (i % 2) x = x * 2 > 9 ? x * 2 - 9 : x * 2;
    sum += x;
  }
  return d.length >= 13 && sum % 10 === 0;
}

/** Steuerliche Identifikationsnummer: 11 цифр, первая не 0, контрольная — ISO 7064 MOD 11,10. */
export function steuerIdValid(s: string): boolean {
  const d = digits(s);
  if (d.length !== 11 || d[0] === '0') return false;
  let product = 10;
  for (let i = 0; i < 10; i++) {
    let sum = (Number(d[i]) + product) % 10;
    if (sum === 0) sum = 10;
    product = (sum * 2) % 11;
  }
  const check = 11 - product;
  return (check === 10 ? 0 : check) === Number(d[10]);
}

const RULES: { re: RegExp; mask: (m: string, ...g: string[]) => string | null }[] = [
  // IBAN: видны страна, контрольные цифры и 2 последних знака
  {
    re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g,
    mask: (m) => {
      if (!ibanValid(m)) return null;
      const c = m.replace(/\s/g, '');
      return `${c.slice(0, 4)} ${DOT.repeat(c.length - 6).replace(/(.{4})(?=.)/g, '$1 ')} ${c.slice(-2)}`;
    },
  },
  // карта: 13–19 цифр (пробелы/дефисы), Luhn — видны последние 4
  { re: /\b\d(?:[ -]?\d){12,18}\b/g, mask: (m) => (luhnValid(m) ? `${DOT.repeat(4)} ${DOT.repeat(4)} ${DOT.repeat(4)} ${digits(m).slice(-4)}` : null) },
  // Steuer-ID: 11 цифр, можно группами «12 345 678 901»
  { re: /\b\d{2} ?\d{3} ?\d{3} ?\d{3}\b/g, mask: (m) => (steuerIdValid(m) ? keepLast(digits(m), 2) : null) },
  // Steuernummer (Berlin и др.: 2/3/5)
  { re: /\b\d{2}\/\d{3}\/\d{5}\b/g, mask: (m) => `${DOT.repeat(2)}/${DOT.repeat(3)}/${keepLast(m.slice(-5), 2)}` },
  // Sozialversicherungsnummer: 2 цифры области, ДДММГГ, буква, 2 цифры, контрольная
  { re: /\b\d{2} ?\d{6} ?[A-Z] ?\d{3}\b/g, mask: (m) => keepLast(m.replace(/\s/g, ''), 2) },
  // номер паспорта / Personalausweis — только рядом со словом, 9–10 знаков, есть цифра
  {
    re: /\b((?:Personal)?ausweis(?:nummer)?|Reisepass(?:nummer)?|Pass(?:nummer|-Nr\.?|nr\.?)|Dokumentennummer|Ausweis-Nr\.?)([^\n]{0,30}?)\b([CFGHJKLMNPRTVWXYZ0-9]{9,10})\b/gi,
    mask: (_m, word, mid, num) => (/\d/.test(num!) ? `${word}${mid}${keepLast(num!, 2)}` : null),
  },
];

/** Текст с замаскированными номерами и сколько замен по видам (для лога). */
export function maskText(text: string): { text: string; masked: number } {
  let masked = 0;
  let out = text;
  for (const r of RULES)
    out = out.replace(r.re, (m: string, ...g: unknown[]) => {
      const x = r.mask(m, ...(g.filter((v) => typeof v === 'string') as string[]));
      if (x === null) return m;
      masked++;
      return x;
    });
  return { text: out, masked };
}
