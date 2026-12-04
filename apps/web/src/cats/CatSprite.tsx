// <CatSprite> (шаг 4.3, арт 64 px): canvas + подписка на общий clock; состояние — из catStore, компонент только рисует.
// Показ — 64 CSS px (целый физический масштаб при DPR 1/2/3). Холст вдвое шире слота: широкие кадры 128×64 (ловля, добыча)
// рисуются тем же масштабом, без скачка на стыке catch → carry. compact — окно на голову и грудь (остров, где пилюля ниже кота).
import { useEffect, useRef, type MouseEvent } from 'react';
import { frameAt, manifest, overlayFor, type Engine, type Frame } from '@kityz/sprites';
import { HALO_ALPHA, HALO_MUTED, catOf, loadAtlas, type Atlas } from './atlas.ts';
import { pointer, subscribe } from './clock.ts';
import { feed, getCat, poke, pokeFrame, setShown } from './catStore.ts';
import { prefs, tapSound } from './sound.tsx';

export type CatSize = 64;
/** Превью: показать клип напрямую, без машины состояний. */
export interface Forced {
  clip: string;
  engine: Engine | null;
  halo: boolean;
  speed: number;
  paused: boolean;
  /** Кадр на паузе (покадровый шаг). */
  step: number;
}

// Предметы над головой — пиксели в координатах кадра 32×32; при кадре 64 каждый — блок 2×2 (K = высота кадра / 32).
const EXCLAIM = [[23, 1], [23, 2], [23, 3], [23, 4], [23, 6]];
const Z = [[0, 0], [1, 0], [2, 0], [1, 1], [0, 2], [1, 2], [2, 2]];
const ZZZ_AT = [[19, 8], [22, 5], [25, 2]];
function drawOverlay(ctx: CanvasRenderingContext2D, o: NonNullable<ReturnType<typeof overlayFor>>, x: number, y: number, scale: number) {
  ctx.fillStyle = o.prop === 'exclaim' ? '#f2f2f2' : 'rgba(242, 242, 242, 0.55)';
  const dots = o.prop === 'exclaim' ? (o.frame ? [] : EXCLAIM) : ZZZ_AT.slice(0, o.frame + 1).flatMap(([zx, zy]) => Z.map(([dx, dy]) => [zx! + dx!, zy! + dy!]));
  for (const [px, py] of dots) ctx.fillRect(x + px! * scale, y + py! * scale, scale, scale);
}
const K = manifest.frameSize[1] / 32;
/** Клипы, где кот лежит: в окне compact (голова и грудь) голова ушла бы за нижний край. */
const LOW = new Set(['lie_down', 'lie', 'sleep']);

/** false — слой строки ещё готовится (atlas ленивый): кадр нарисуем на следующем тике. */
function draw(ctx: CanvasRenderingContext2D, atlas: Atlas, f: Frame, cat: string, halo: boolean, overlay: ReturnType<typeof overlayFor>): boolean {
  const cv = ctx.canvas;
  if (f.hidden) return ctx.clearRect(0, 0, cv.width, cv.height), true;
  const clip = f.clip === 'special' ? manifest.cats[cat]!.special : manifest.clips[f.clip];
  if (!clip) return true;
  const [fw, fh] = clip.frameSize ?? manifest.frameSize;
  const [, ay] = clip.anchor ?? manifest.anchor;
  const rowY = clip.row * manifest.frameSize[1];
  const rowW = clip.frames * fw;
  const body = atlas.layer(f.collar ?? 'none', rowY, rowW, fh);
  const ring = halo ? atlas.layer('halo', rowY, rowW, fh) : null;
  if (!body || (halo && !ring)) return false;
  ctx.clearRect(0, 0, cv.width, cv.height);
  // один масштаб для всех клипов — по высоте кадра; широкий кадр занимает больше холста, а не уменьшается
  const scale = Math.max(1, Math.floor(cv.height / fh));
  const w = fw * scale;
  const x = Math.round((cv.width - w) / 2);
  const y = cv.height - (ay + 1) * scale; // строка пола кадра (anchor) — нижняя строка слота; запас сверху — на прыжки
  const sx = f.frame * fw;
  ctx.save();
  if (f.flip) ctx.setTransform(-1, 0, 0, 1, cv.width, 0);
  if (ring) {
    ctx.globalAlpha = f.muted ? HALO_MUTED / HALO_ALPHA : 1;
    ctx.drawImage(ring, sx, 0, fw, fh, x, y, w, fh * scale);
    ctx.globalAlpha = 1;
  }
  ctx.drawImage(body, sx, 0, fw, fh, x, y, w, fh * scale);
  ctx.restore();
  // предметы — в координатах обычного кадра, по центру холста
  if (overlay) drawOverlay(ctx, overlay, Math.round((cv.width - manifest.frameSize[0] * scale) / 2), y, scale * K);
  return true;
}

/** agent — ключ состояния в catStore; catId — какой кот (по умолчанию кот этого агента). */
export function CatSprite({ agent, size = 64, forced, catId, compact = false }: { agent: string; size?: CatSize; forced?: Forced; catId?: string; compact?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const cat = catId ?? catOf(agent);
  const forcedRef = useRef(forced);
  forcedRef.current = forced;

  useEffect(() => {
    const cv = ref.current;
    const load = cat ? loadAtlas(cat) : null;
    if (!cv || !load || !cat) return;
    const dpr = Math.round(window.devicePixelRatio || 1);
    cv.width = size * 2 * dpr;
    cv.height = size * dpr;
    const ctx = cv.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    let atlas: Atlas | null = null;
    let last = '';
    let seenPointer = -1;
    let visible = true;
    const t0 = Date.now();
    const tick = (now: number): number => {
      if (!atlas || !visible) return now + 1_000;
      const fz = forcedRef.current;
      let f: Frame;
      if (fz) {
        const clip = fz.clip === 'special' ? manifest.cats[cat]!.special : manifest.clips[fz.clip]!;
        const frame = fz.paused || !clip.fps ? fz.step % clip.frames : Math.floor(((now - t0) * clip.fps * fz.speed) / 1000) % clip.frames;
        f = { clip: fz.clip, frame, flip: false, collar: fz.engine, dx: 0, hidden: false, muted: false };
      } else {
        // взгляд: позиция курсора относительно морды кота (верхняя треть слота)
        if (pointer.fine && pointer.version !== seenPointer) {
          seenPointer = pointer.version;
          const r = cv.getBoundingClientRect();
          feed(agent, { t: 'pointer', at: { dx: pointer.x - (r.left + r.width / 2), dy: pointer.y - (r.top + r.height * 0.4) } });
        }
        f = frameAt(getCat(agent), now, manifest);
        const p = pokeFrame(agent, now);
        if (p) f = { ...f, ...p, dx: 0, flip: false };
      }
      const halo = fz ? fz.halo : true;
      const overlay = fz ? null : overlayFor(f.clip, f.muted, now);
      const key = `${f.clip}|${f.frame}|${f.flip}|${f.collar}|${f.hidden}|${f.muted}|${halo}|${f.dx.toFixed(3)}|${overlay?.prop}${overlay?.frame}`;
      // когда понадобится следующий кадр: по fps клипа (бег за край — каждый кадр), мигание оверлея — 250 мс
      const def = f.clip === 'special' ? manifest.cats[cat]?.special : manifest.clips[f.clip];
      const fps = (def?.fps ?? 1) * (fz?.speed ?? 1);
      // полпериода: границу кадра мы не знаем точно — опоздание не больше половины кадра, а будим в разы реже, чем rAF
      const next = f.dx ? now : Math.min(now + 500 / fps, overlay ? now + 125 : Infinity, now + 1_000);
      if (key === last) return next; // рисуем только при смене кадра
      // бег за край при ловле файла — сдвигом элемента на ширину карточки
      const box = cv.closest('.card')?.clientWidth ?? size * 4;
      cv.style.transform = f.dx ? `translateX(${Math.round(f.dx * box)}px)` : '';
      cv.classList.toggle('low', LOW.has(f.clip)); // лёжа голова ниже — окно compact опускается за ней
      if (draw(ctx, atlas, f, cat, halo, overlay)) last = key;
      else return now + 50; // слой строки ещё готовится
      return next;
    };
    void load.then((a) => {
      atlas = a;
      tick(Date.now());
    });
    const io = new IntersectionObserver(([e]) => {
      visible = !!e?.isIntersecting;
      if (!forcedRef.current) setShown(agent, cv, visible); // кот на экране — может звучать (4.4)
    });
    io.observe(cv);
    const off = subscribe(tick);
    return () => {
      off();
      io.disconnect();
      setShown(agent, cv, false);
    };
  }, [agent, cat, size]);

  // «не тыкай в кота» (пасхалка): тап по коту — не переход по карточке
  const onPoke = (e: MouseEvent) => {
    if (forced || !prefs().eggs) return;
    e.preventDefault();
    e.stopPropagation();
    if (poke(agent) === 'mrrr') tapSound();
  };
  if (!cat) return <span className="cat cat-empty" style={{ width: size, height: size }} aria-hidden="true" />;
  // холст вдвое шире слота, лишнее — отрицательными полями: в раскладке кот занимает size×size
  const canvas = <canvas ref={ref} className="cat" style={{ width: size * 2, height: size, marginInline: -size / 2 }} aria-hidden="true" onClick={onPoke} />;
  return compact ? <span className="cat-crop">{canvas}</span> : canvas;
}
