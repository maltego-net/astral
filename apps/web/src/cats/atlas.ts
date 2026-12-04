// Листы котов в браузере (шаги 4.3, 64 px): настоящий лист из dist/cats, иначе заглушка из dist/placeholders.
// Лист 64 px — до 2560×1536 (~15 МБ RGBA на копию), поэтому целиком не держим: слои (ошейник движка, halo) готовятся
// лениво по строкам клипов, которые реально показываются, и живут в небольшом LRU на кота. Приглушённое halo — тот же слой
// с меньшей прозрачностью (globalAlpha), а не отдельная копия.
import { ENGINE_COLORS } from '@kityz/core';
import { haloImage, hexRgb, manifest, recolor } from '@kityz/sprites';

const real = import.meta.glob<string>('../../../../packages/sprites/dist/cats/*/sheet.png', { query: '?url', import: 'default', eager: true });
const stub = import.meta.glob<string>('../../../../packages/sprites/dist/placeholders/*/sheet.png', { query: '?url', import: 'default', eager: true });
const byFolder = (g: Record<string, string>) => Object.fromEntries(Object.entries(g).map(([k, v]) => [k.split('/').at(-2)!, v]));
const REAL = byFolder(real);
const STUB = byFolder(stub);

/** Кот агента: id кота в manifest (dev → kevin). */
export const catOf = (agent: string) => Object.entries(manifest.cats).find(([, c]) => c.agent === agent)?.[0] ?? null;
/** Нарисован ли кот (не заглушка «?»). */
export const hasArt = (cat: string | null) => !!cat && cat in REAL;
export const sheetUrl = (cat: string) => REAL[cat] ?? STUB[cat] ?? null;
export const isPlaceholder = (cat: string) => !REAL[cat];

export type Layer = 'claude' | 'codex' | 'none' | 'halo';
export interface Atlas {
  /** Слой одной строки листа (y — верх строки, w×h — её занятая часть); null — ещё готовится, нарисовать позже. */
  layer(kind: Layer, y: number, w: number, h: number): ImageBitmap | null;
}
const NONE = '#6b6c74';
const HALO = '#ffffff';
/** Прозрачность halo; у спящего и офлайн слой рисуется с globalAlpha = HALO_MUTED / HALO_ALPHA. */
export const HALO_ALPHA = 46;
export const HALO_MUTED = 18;
/** Сколько слоёв-строк держать на кота: активный клип × (ошейник + halo) + несколько недавних. */
const MAX_LAYERS = 12;

const cache = new Map<string, Promise<Atlas>>();

function sheetAtlas(img: HTMLImageElement): Atlas {
  const ready = new Map<string, ImageBitmap>();
  const pending = new Set<string>();
  const key = hexRgb(manifest.collar.keyColor);
  const tint: Record<Exclude<Layer, 'halo'>, string> = { claude: ENGINE_COLORS.claude, codex: ENGINE_COLORS.codex, none: NONE };
  async function build(id: string, kind: Layer, y: number, w: number, h: number) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(img, 0, y, w, h, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    const px = kind === 'halo' ? haloImage(data, w, h, hexRgb(HALO), HALO_ALPHA) : recolor(data, key, hexRgb(tint[kind]));
    ready.set(id, await createImageBitmap(new ImageData(new Uint8ClampedArray(px), w, h)));
    pending.delete(id);
    // LRU: Map хранит порядок вставки, layer() освежает запись — первыми уходят самые давние строки
    for (const [k, b] of ready) {
      if (ready.size <= MAX_LAYERS) break;
      b.close();
      ready.delete(k);
    }
  }
  return {
    layer(kind, y, w, h) {
      const id = `${kind}:${y}:${w}`;
      const b = ready.get(id);
      if (b) {
        ready.delete(id);
        ready.set(id, b);
        return b;
      }
      if (!pending.has(id)) {
        pending.add(id);
        void build(id, kind, y, w, h).catch(() => pending.delete(id));
      }
      return null;
    },
  };
}

export function loadAtlas(cat: string): Promise<Atlas> | null {
  const url = sheetUrl(cat);
  if (!url) return null;
  let p = cache.get(url);
  if (!p) {
    p = (async () => {
      const img = new Image();
      img.src = url;
      await img.decode();
      return sheetAtlas(img);
    })();
    cache.set(url, p);
  }
  return p;
}

// листы котов экрана Crew — заранее (только сжатый PNG; слои строк готовятся по мере показа)
export const preloadCats = () => Object.keys(manifest.cats).forEach((c) => void loadAtlas(c));
