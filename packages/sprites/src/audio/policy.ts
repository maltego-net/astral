// Когда кот звучит (шаг 4.4) — чистые функции: кадры клипа → звуки, правила, лимит частоты, тихие часы.
import type { Manifest } from '../contract.ts';
import type { Frame } from '../runtime/machine.ts';
import type { Category } from './engine.ts';

export interface SoundReq {
  cat: string;
  id: string;
  category: Category;
}
/** Важность: из кандидатов одного окна играет самый левый. meow — «ждёт меня». */
export const PRIORITY = ['meow', 'mug_break', 'hiss', 'whoosh', 'mrrr', 'purr', 'click'];
export const GLOBAL_GAP_MS = 700;
export const SAME_GAP_MS = 10_000;
/** Мурчание — тише остальных. */
export const QUIET_GAIN = 0.3;

/** Что кот показывал в прошлый раз; lap — сколько раз клип прокрутился с входа (once — только на первом круге). */
export interface Seen {
  clip: string;
  frame: number;
  lap: number;
}
export type ClipSound = NonNullable<Manifest['clips'][string]['sounds']>[number];

const clipOf = (m: Manifest, clip: string, cat: string | null) => (clip === 'special' ? (cat ? m.cats[cat]?.special : undefined) : m.clips[clip]);

/** Звуки кадров, через которые кот прошёл с прошлого взгляда (кадры могли проскочить). Петли (loop) — не здесь, см. loopSound. */
export function step(prev: Seen | null, f: Frame, m: Manifest, cat: string | null): { seen: Seen; play: ClipSound[] } {
  const entered = !prev || prev.clip !== f.clip;
  const wrapped = !entered && f.frame < prev.frame;
  const seen = { clip: f.clip, frame: f.frame, lap: entered ? 0 : prev.lap + (wrapped ? 1 : 0) };
  if (f.hidden || (!entered && f.frame === prev.frame)) return { seen, play: [] };
  const hit = (n: number) => (entered ? n <= f.frame : wrapped ? n > prev.frame || n <= f.frame : n > prev.frame && n <= f.frame);
  const play = (clipOf(m, f.clip, cat)?.sounds ?? []).filter((s) => !s.loop && hit(s.frame) && (!s.once || (seen.lap === 0 && !wrapped)));
  return { seen, play };
}

/** Петля клипа (мурчание во сне), если есть. */
export const loopSound = (m: Manifest, f: Frame, cat: string | null) => (f.hidden ? undefined : clipOf(m, f.clip, cat)?.sounds?.find((s) => s.loop));

export interface Gate {
  enabled: boolean;
  categories: Record<Category, boolean>;
  tabVisible: boolean;
  quiet: boolean;
  catVisible(cat: string): boolean;
}
/** Все условия сразу. Невидимый кот молчит — кроме мяу «ждёт меня»: единственный зовущий звук. */
export const allowed = (r: SoundReq, g: Gate) => g.enabled && g.categories[r.category] && g.tabVisible && !g.quiet && (r.id === 'meow' || g.catVisible(r.cat));

/** Лимит частоты: не чаще раза в 700 мс всего и раза в 10 с на звук кота; из кандидатов окна — самый важный. */
export function createLimiter() {
  let last = -Infinity;
  const seen = new Map<string, number>();
  const rank = (id: string) => (PRIORITY.indexOf(id) + PRIORITY.length + 1) % (PRIORITY.length + 1); // неизвестные — в конец
  return {
    pick(cands: SoundReq[], now: number): SoundReq | null {
      if (now - last < GLOBAL_GAP_MS) return null;
      const r = cands.filter((c) => now - (seen.get(`${c.cat}:${c.id}`) ?? -Infinity) >= SAME_GAP_MS).sort((a, b) => rank(a.id) - rank(b.id))[0];
      if (!r) return null;
      last = now;
      seen.set(`${r.cat}:${r.id}`, now);
      return r;
    },
  };
}

/** «23:00-08:00» — сейчас тихие часы? По часам tz (по умолчанию — часы устройства); через полночь тоже. */
export function inQuietHours(now: number, hours: string | null | undefined, tz?: string): boolean {
  const m = hours?.match(/^(\d\d):(\d\d)-(\d\d):(\d\d)$/);
  if (!m) return false;
  const from = Number(m[1]) * 60 + Number(m[2]);
  const to = Number(m[3]) * 60 + Number(m[4]);
  const parts = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(tz && { timeZone: tz }) }).formatToParts(now);
  const t = Number(parts.find((p) => p.type === 'hour')?.value) * 60 + Number(parts.find((p) => p.type === 'minute')?.value);
  return from <= to ? t >= from && t < to : t >= from || t < to;
}
