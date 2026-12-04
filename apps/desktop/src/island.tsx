// Окно-остров: та же <Island>, что в вебе, на транспорте через Rust. Прямоугольник пилюли уходит в Rust для click-through,
// наведение (край экрана → раскрыть, ушёл → свернуть) решает Rust и шлёт событием `island-hover`.
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { ENGINE_COLORS } from '@kityz/core';
import { setTransport, startLive } from '@kityz/web/src/api.ts';
import { useCatFeed } from '@kityz/web/src/cats/catStore.ts';
import { preloadCats } from '@kityz/web/src/cats/atlas.ts';
import { useSound } from '@kityz/web/src/cats/sound.tsx';
import { useParties } from '@kityz/web/src/cats/party.tsx';
import { Island } from '@kityz/web/src/island/Island.tsx';
import { closeIsland, island, openIsland, useIsland } from '@kityz/web/src/island/store.ts';
import { tauriTransport } from './transport.ts';
import '@kityz/web/src/fonts.css';
import '@kityz/web/src/styles.css';
import './desktop.css';

setTransport(tauriTransport);
for (const [engine, color] of Object.entries(ENGINE_COLORS)) document.documentElement.style.setProperty(`--engine-${engine}`, color);

/** Сообщает Rust, где пилюля (логические px окна) и раскрыта ли она: свёрнутая пропускает клики всегда, раскрытая — вне себя. */
function useRectSync() {
  useEffect(() => {
    let last = '';
    const send = () => {
      const el = document.querySelector('.island');
      const r = el?.getBoundingClientRect();
      const v = r ? [r.x, r.y, r.width, r.height].map(Math.round) : [0, 0, 0, 0];
      const open = !!el?.matches('.mode-open, .mode-drop');
      const key = `${v.join()}${open}`;
      if (key !== last) void invoke('island_rect', { x: v[0], y: v[1], w: v[2], h: v[3], open }), (last = key);
    };
    // пилюля морфится анимацией — шлём на каждом кадре, пока размер меняется, но только при изменении
    let raf = 0;
    const loop = () => (send(), (raf = requestAnimationFrame(loop)));
    const mo = new MutationObserver(() => {
      cancelAnimationFrame(raf);
      loop();
      setTimeout(() => cancelAnimationFrame(raf), 700);
    });
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });
    send();
    return () => (mo.disconnect(), cancelAnimationFrame(raf));
  }, []);
}

/** Окно без активации (клик по пилюле не крадёт фокус); поле ввода берёт клавиатуру, пилюля свернулась — клавиатура возвращается. */
let keyboard = false;
const takeKeyboard = (on: boolean) => keyboard !== on && ((keyboard = on), void invoke('island_focus', { on }));

/** Наведение — из Rust: ушёл курсор — свернуть, если открыто наведением и я не печатаю. Ctrl+Alt+K — сразу в поле чата. */
function useEdgeHover() {
  useEffect(() => {
    const offs = [
      listen<boolean>('island-hover', (e) => {
        const s = island();
        if (e.payload) return void (!s.open && openIsland('hover'));
        if (s.openedBy === 'hover' && !s.composer && !keyboard) closeIsland();
      }),
      listen('island-summon', () => {
        if (island().open && keyboard) return closeIsland();
        openIsland('click');
        takeKeyboard(true);
        setTimeout(() => document.querySelector<HTMLTextAreaElement>('.quick-input textarea')?.focus(), 60);
      }),
    ];
    // клик в поле ввода — окно берёт клавиатуру; клавиатура была у нас и ушла в другое окно — пилюля сворачивается
    const down = (e: PointerEvent) => (e.target as HTMLElement).closest('textarea, input:not([type=checkbox]):not([type=file])') && takeKeyboard(true);
    const blur = () => keyboard && (takeKeyboard(false), !island().composer && closeIsland());
    addEventListener('pointerdown', down, true);
    addEventListener('blur', blur);
    return () => {
      offs.forEach((p) => void p.then((f) => f()));
      removeEventListener('pointerdown', down, true);
      removeEventListener('blur', blur);
    };
  }, []);
  useIsland();
  const open = island().open;
  useEffect(() => void (!open && takeKeyboard(false)), [open]);
}

/** Ссылки острова (#/approvals, #/task/…) открывают веб-приложение в браузере, а не уводят само окно-пилюлю. */
function useWebLinks() {
  useEffect(() => {
    const on = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest('a[href^="#/"]');
      if (a) (e.preventDefault(), void invoke('open_web', { path: a.getAttribute('href') }));
    };
    addEventListener('click', on, true);
    return () => removeEventListener('click', on, true);
  }, []);
}

function Desktop() {
  useEffect(startLive, []);
  useEffect(preloadCats, []);
  useCatFeed();
  useSound();
  useParties();
  useRectSync();
  useEdgeHover();
  useWebLinks();
  return (
    <div className="app desktop">
      <Island />
    </div>
  );
}

// ошибки — в терминал desktop:dev; упавшее дерево React монтируется заново, а не пропадает до перезапуска
const report = (msg: string) => void invoke('log', { msg }).catch(() => {});
addEventListener('error', (e) => report(`${e.message} @ ${e.filename}:${e.lineno}`));
addEventListener('unhandledrejection', (e) => report(`unhandled: ${e.reason instanceof Error ? e.reason.stack : String(e.reason)}`));
const root = createRoot(document.getElementById('root')!, {
  onUncaughtError: (err) => (report(`render: ${err instanceof Error ? err.stack : String(err)}`), setTimeout(mount, 1_000)),
});
const mount = () =>
  root.render(
    <StrictMode>
      <Desktop />
    </StrictMode>,
  );
mount();
