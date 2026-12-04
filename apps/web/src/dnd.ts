// Перетаскивание карточек указателем — мышь и палец одним кодом, без библиотек.
// Мышь: перенос начинается после сдвига на 5 px (иначе это клик). Палец: после удержания 280 мс (сдвиг раньше — прокрутка).
// Цель — ближайший [data-drop] под указателем, над ней класс drop-over; у краёв доска и экран прокручиваются сами.
// Отпустил над целью — onDrop(id, ключ цели). Esc или отмена жеста — ничего не меняется.
import type { PointerEvent as ReactPointerEvent } from 'react';

const MOVE_PX = 5;
const HOLD_MS = 280;
const EDGE = 56;

let dragging = false;
// во время переноса пальцем страница не должна прокручиваться; слушатель ставится один раз, работает только при переносе
if (typeof window !== 'undefined') addEventListener('touchmove', (e) => dragging && e.preventDefault(), { passive: false });

/** Свойства для перетаскиваемого элемента; кнопки и поля внутри с [data-nodrag] перенос не начинают. */
export function dragSource(id: string, onDrop: (id: string, target: string) => void) {
  return { onPointerDown: (e: ReactPointerEvent<HTMLElement>) => begin(e, id, onDrop) };
}

function begin(e: ReactPointerEvent<HTMLElement>, id: string, onDrop: (id: string, target: string) => void) {
  if (e.button !== 0 || (e.target as Element).closest('[data-nodrag], input, select, textarea')) return;
  const card = e.currentTarget;
  const touch = e.pointerType === 'touch';
  const x0 = e.clientX, y0 = e.clientY;
  let x = x0, y = y0;
  let ghost: HTMLElement | null = null;
  let over: HTMLElement | null = null;
  let hold = 0, scroll = 0;
  let dx = 0, dy = 0;

  const start = () => {
    dragging = true;
    const r = card.getBoundingClientRect();
    dx = x0 - r.left;
    dy = y0 - r.top;
    ghost = card.cloneNode(true) as HTMLElement;
    ghost.classList.add('drag-ghost');
    ghost.style.width = `${r.width}px`;
    document.body.append(ghost);
    card.classList.add('dragging');
    if (touch) navigator.vibrate?.(8);
    place();
    scroll = requestAnimationFrame(autoscroll);
  };
  const place = () => {
    if (!ghost) return;
    ghost.style.transform = `translate(${x - dx}px, ${y - dy}px)`;
    const target = (document.elementFromPoint(x, y)?.closest('[data-drop]') as HTMLElement | null) ?? null;
    if (target !== over) {
      over?.classList.remove('drop-over');
      target?.classList.add('drop-over');
      over = target;
    }
  };
  // у края доски — горизонтальная прокрутка, у края экрана — вертикальная
  const autoscroll = () => {
    const board = card.closest('.task-board') as HTMLElement | null;
    if (board) {
      const r = board.getBoundingClientRect();
      if (x < r.left + EDGE) board.scrollLeft -= 12;
      else if (x > r.right - EDGE) board.scrollLeft += 12;
    }
    const screen = card.closest('.screen') as HTMLElement | null;
    if (screen) {
      const r = screen.getBoundingClientRect();
      if (y < r.top + EDGE) screen.scrollTop -= 12;
      else if (y > r.bottom - EDGE) screen.scrollTop += 12;
    }
    place();
    scroll = requestAnimationFrame(autoscroll);
  };

  const move = (ev: PointerEvent) => {
    x = ev.clientX;
    y = ev.clientY;
    if (ghost) return place();
    const far = Math.hypot(x - x0, y - y0) > MOVE_PX;
    if (touch && far) return stop(); // палец поехал до удержания — это прокрутка, не перенос
    if (!touch && far) start();
  };
  const up = () => {
    const key = over?.dataset.drop;
    const moved = !!ghost;
    stop();
    if (!moved) return;
    // клик после переноса не открывает карточку; если клика не будет, глушитель снимается на следующем тике
    addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => removeEventListener('click', swallow, true), 0);
    if (key) onDrop(id, key);
  };
  const swallow = (c: MouseEvent) => (c.stopPropagation(), c.preventDefault());
  const key = (ev: KeyboardEvent) => ev.key === 'Escape' && ((over = null), stop());
  function stop() {
    clearTimeout(hold);
    cancelAnimationFrame(scroll);
    dragging = false;
    ghost?.remove();
    ghost = null;
    over?.classList.remove('drop-over');
    card.classList.remove('dragging');
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
    removeEventListener('pointercancel', stop);
    removeEventListener('keydown', key);
  }

  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
  addEventListener('pointercancel', stop);
  addEventListener('keydown', key);
  if (touch) hold = window.setTimeout(start, HOLD_MS);
}
