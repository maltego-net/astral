// Тема: Light / Auto / Dark (System → This device). data-theme на <html>; Auto — без атрибута, по системе.
// Выбор — в localStorage этого браузера; нет доступа (приватный режим) — Auto.
import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'auto' | 'dark';
const KEY = 'astral.theme';
const subs = new Set<() => void>();

function read(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

/** Атрибут на <html> и цвет строки состояния PWA (theme-color) — по фону активной темы. */
function apply(t: Theme) {
  const root = document.documentElement;
  if (t === 'auto') root.removeAttribute('data-theme');
  else root.dataset.theme = t;
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
  if (bg) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg);
}

export function setTheme(t: Theme) {
  try {
    if (t === 'auto') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch {}
  apply(t);
  subs.forEach((f) => f());
}

export const useTheme = () => useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), read);

// при загрузке модуля (до первого рендера) и при смене системной темы в режиме Auto
if (typeof document !== 'undefined') {
  apply(read());
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => read() === 'auto' && apply('auto'));
}
