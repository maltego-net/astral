import './theme.ts'; // тема — до первого рендера
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { detectDemo } from './version.ts';
import './fonts.css';
import './styles.css';

// демо-режим (?demo=<scene>) — только dev-сборка: подменяет API выдуманными данными до первого рендера
const demo = import.meta.env.DEV && new URLSearchParams(location.search).has('demo');
if (demo) await import('./demo/demo.ts');
else await detectDemo();

// service worker — для Web Push (шаг 2.7); офлайн-кэша нет
if ('serviceWorker' in navigator && !demo) void navigator.serviceWorker.register('/sw.js');

// iOS (PWA): после клавиатуры или колеса выбора окно остаётся сдвинутым и укороченным — нижнее меню «висит» посреди экрана.
// Страница сама не прокручивается (прокручивается .screen), поэтому окно всегда возвращаем в начало.
const resetViewport = () => setTimeout(() => !document.activeElement?.matches('input, textarea, select') && window.scrollTo(0, 0), 60);
addEventListener('focusout', resetViewport);
window.visualViewport?.addEventListener('resize', resetViewport);

// iOS 26, приложение с экрана «Домой»: при прозрачной строке состояния окно короче экрана на её высоту, низ закрыт
// чёрной полосой. Высота = окно + отступ под строкой состояния: при сплошной строке отступ 0 и высота = окну,
// при прозрачной — до самого низа. Больше экрана не бывает (в альбомной ориентации стороны меняются местами).
if ((navigator as { standalone?: boolean }).standalone === true) {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;padding-top:env(safe-area-inset-top)';
  document.documentElement.append(probe);
  const fit = () => {
    const top = parseFloat(getComputedStyle(probe).paddingTop) || 0;
    const screenH = matchMedia('(orientation: landscape)').matches ? screen.width : screen.height;
    document.documentElement.style.setProperty('--app-h', `${Math.min(screenH, innerHeight + top)}px`);
  };
  fit();
  addEventListener('orientationchange', () => setTimeout(fit, 300));
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
