import { createHash, timingSafeEqual } from 'node:crypto';

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** Токен из заголовка `Authorization: Bearer <token>`. */
export const bearer = (header: string | undefined) => (header?.startsWith('Bearer ') ? header.slice(7) : undefined);

/**
 * По предъявленному токену находит, чей он: `{ "home-pc": "..." }` → `"home-pc"`.
 * Сравнение через timingSafeEqual по sha256 (одинаковая длина) и всегда по всем записям,
 * чтобы время ответа не выдавало, с какой записью совпало.
 */
export function tokenMatcher(tokens: Record<string, string>) {
  const entries = Object.entries(tokens).map(([owner, t]) => [owner, sha256(t)] as const);
  return (presented: string | undefined): string | null => {
    if (!presented) return null;
    const h = sha256(presented);
    let owner: string | null = null;
    for (const [o, d] of entries) if (timingSafeEqual(h, d)) owner = o;
    return owner;
  };
}
