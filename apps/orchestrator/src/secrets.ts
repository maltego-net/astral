// Секреты в БД (5.3): ссылки календарей шифруются AES-256-GCM ключом SECRETS_KEY из .env (32 байта base64).
// Наружу уходит только подсказка `calendar.google.com/…a1b2`; сама ссылка живёт только в памяти на время загрузки.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const status = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

/** Ключ из base64; пусто — секреты выключены (подписки не создаются, понятная ошибка). */
export function secretsKey(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  const k = Buffer.from(raw, 'base64');
  if (k.length !== 32) throw new Error('SECRETS_KEY must be 32 bytes in base64 (npm run secret)');
  return k;
}

export function encrypt(key: Buffer | null, plain: string): string {
  if (!key) throw status('Set SECRETS_KEY in .env first (npm run secret), then restart the orchestrator', 400);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

export function decrypt(key: Buffer | null, enc: string): string {
  if (!key) throw status('Set SECRETS_KEY in .env first (npm run secret), then restart the orchestrator', 400);
  try {
    const [iv, tag, data] = enc.split('.').map((s) => Buffer.from(s, 'base64')) as [Buffer, Buffer, Buffer];
    const d = createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch {
    throw status("Can't decrypt the calendar link (SECRETS_KEY changed?) — re-add the calendar", 409);
  }
}

/** `…/ical/x/private-9f3ea1b2/basic.ics` → `calendar.google.com/…a1b2`: хост и 4 последних символа секретной части (типовое имя файла пропускаем). */
export function urlHint(url: string): string {
  const u = new URL(url);
  const segs = u.pathname.split('/').filter(Boolean);
  if (segs.length > 1 && /^(basic|full|calendar|ical|feed)?\.ics$/i.test(segs.at(-1)!)) segs.pop();
  const tail = (segs.at(-1) ?? '').replace(/\.ics$/i, '');
  return `${u.hostname}/…${tail.slice(-4)}`;
}
