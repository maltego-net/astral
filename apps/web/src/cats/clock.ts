// Один requestAnimationFrame на всё приложение (шаг 4.3). Подписчики сами решают, рисовать ли (только при смене кадра).
// На скрытой вкладке цикл стоит; время при этом «идёт» — кот после возвращения показывает правильный кадр.
/** Возвращает, когда нужна следующая перерисовка (мс, Date.now()); ничего — на следующем кадре. */
type Tick = (now: number) => number | void;
const subs = new Set<Tick>();
let raf = 0;

/** Последняя позиция курсора (на устройствах с мышью); version растёт при каждом движении. */
export const pointer = { x: 0, y: 0, version: 0, fine: false };
if (typeof window !== 'undefined') {
  pointer.fine = matchMedia('(pointer: fine) and (hover: hover)').matches;
  if (pointer.fine)
    addEventListener(
      'pointermove',
      (e) => {
        pointer.x = e.clientX;
        pointer.y = e.clientY;
        pointer.version++;
        wake();
      },
      { passive: true },
    );
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
}

/** Если ближайшая смена кадра дальше этого, спим на setTimeout вместо холостого rAF (покой и батарея, 4.7). */
const SLEEP_AFTER_MS = 40;
let timer = 0;

function loop() {
  raf = 0;
  timer = 0;
  const now = Date.now();
  let next = Infinity;
  for (const f of subs) next = Math.min(next, f(now) ?? now);
  if (!subs.size || document.hidden) return;
  if (next - now > SLEEP_AFTER_MS) timer = window.setTimeout(loop, Math.min(next - now, 1_000));
  else raf = requestAnimationFrame(loop);
}
const start = () => {
  if (!raf && !timer && subs.size && !document.hidden) raf = requestAnimationFrame(loop);
};
const stop = () => {
  cancelAnimationFrame(raf);
  clearTimeout(timer);
  raf = timer = 0;
};
/** Что-то изменилось (событие агента, курсор): проснуться сейчас, не дожидаясь таймера. */
export function wake() {
  if (raf || !subs.size || document.hidden) return;
  clearTimeout(timer);
  timer = 0;
  raf = requestAnimationFrame(loop);
}

export function subscribe(f: Tick): () => void {
  subs.add(f);
  start();
  return () => {
    subs.delete(f);
    if (!subs.size) stop();
  };
}
