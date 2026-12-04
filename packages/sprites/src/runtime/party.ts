// Праздники и пасхалки на клиенте (шаг 4.5) — чистые функции; их же возьмут остров (4.6) и Tauri (4.8).

export interface CelebrationMsg {
  id: string;
  agentId: string;
  taskId: string;
  kind: 'prey' | 'role' | 'zoomies';
  reasons: string[];
  createdAt: string;
}

/** Пропущенные (приложение было закрыто): последние 2 — анимацией, остальные — одной строкой. list — новые первыми. */
export const MAX_REPLAY = 2;
export function splitMissed<C extends CelebrationMsg>(list: C[]): { play: C[]; rest: C[] } {
  return { play: list.slice(0, MAX_REPLAY).reverse(), rest: list.slice(MAX_REPLAY) };
}

/** Подпись-чип под котом: первая причина. */
export const chipText = (c: CelebrationMsg, name: string) => (c.kind === 'zoomies' ? `${name} had the 3am zoomies` : (c.reasons[0] ?? 'Strong task'));

/** «While you were away: 3 strong tasks. Felix finished an epic.» */
export function awayLine(rest: CelebrationMsg[], name: (agent: string) => string): string {
  const strong = rest.filter((c) => c.kind !== 'zoomies');
  const epic = strong.find((c) => c.reasons.includes('Epic done'));
  const parts = [strong.length && `${strong.length} strong task${strong.length === 1 ? '' : 's'}.`, epic && `${name(epic.agentId)} finished an epic.`, rest.length > strong.length && `${rest.length - strong.length} night zoomies.`];
  return `While you were away: ${parts.filter(Boolean).join(' ')}`;
}

/** «Не тыкай в кота»: тап → мррр; 5 тапов за 2 с → кот распушился и 10 с не реагирует. */
export interface Poke {
  taps: number[];
  sulkUntil: number;
}
export const POKE = { windowMs: 2_000, taps: 5, sulkMs: 10_000 };
export function pokeStep(p: Poke, now: number): { p: Poke; react: 'mrrr' | 'huff' | null } {
  if (now < p.sulkUntil) return { p, react: null };
  const taps = [...p.taps.filter((t) => now - t < POKE.windowMs), now];
  if (taps.length >= POKE.taps) return { p: { taps: [], sulkUntil: now + POKE.sulkMs }, react: 'huff' };
  return { p: { taps, sulkUntil: 0 }, react: 'mrrr' };
}

/** «Все спят в коробке»: оба (все) движка на лимите. Возвращает ближайший сброс или null — коробки нет. */
export function boxUntil(engines: { state: string; resetAt: string | null }[]): string | null {
  if (!engines.length || !engines.every((e) => e.state === 'exhausted')) return null;
  return engines.map((e) => e.resetAt ?? '').filter(Boolean).sort()[0] ?? '';
}

/** «2:14» до сброса; меньше минуты — «0:00». */
export function clockLeft(to: string, now: number): string {
  const m = Math.max(0, Math.floor((Date.parse(to) - now) / 60_000));
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

/** Оверлей над котом: «!» у ждущего (мигает), «zzz» у спящего и офлайн. */
export function overlayFor(clip: string, muted: boolean, now: number): { prop: 'exclaim' | 'zzz'; frame: number } | null {
  if (clip === 'wait') return { prop: 'exclaim', frame: Math.floor(now / 250) % 2 };
  if (clip === 'sleep' || (clip === 'lie' && muted)) return { prop: 'zzz', frame: Math.floor(now / 500) % 3 };
  return null;
}
