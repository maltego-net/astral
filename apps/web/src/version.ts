// Версия сборки и «Update available» (шаг 4.7): iPhone в standalone может держать старый index.html.
// При возврате во вкладку и раз в 30 минут сверяем свой коммит с GET /version; другой — тост с Reload.
import { api, setToken } from './api.ts';

declare const __APP_VERSION__: string;
declare const __APP_COMMIT__: string;
export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';
export const APP_COMMIT = typeof __APP_COMMIT__ === 'string' ? __APP_COMMIT__ : 'dev';

/** Сервер запущен `npm run demo` (6.6): баннер «Demo — data is made up». */
export let SERVER_DEMO = false;
/** npm run setup: агенты без изоляции — баннер, пока не исправлено (6.6). */
export let SERVER_UNISOLATED = false;

/** До первого рендера: демо-сервер? Тогда ссылка ?token=… из `npm run demo` входит сама (на настоящем сервере — игнорируется). */
export async function detectDemo() {
  const q = new URLSearchParams(location.search);
  const t = q.get('token');
  if (t) history.replaceState(null, '', location.pathname + location.hash);
  try {
    const v = await api<{ demo?: boolean; unisolated?: boolean }>('/version');
    SERVER_DEMO = v.demo === true;
    SERVER_UNISOLATED = v.unisolated === true;
  } catch {}
  if (SERVER_DEMO && t) setToken(t);
}

let shown = false;
function offerReload() {
  if (shown) return;
  shown = true;
  const el = Object.assign(document.createElement('div'), { className: 'toast update-toast', role: 'status' });
  el.append('Update available · ');
  const b = Object.assign(document.createElement('button'), { className: 'link', textContent: 'Reload' });
  b.onclick = () => location.reload();
  el.append(b);
  document.body.append(el);
}

export async function checkVersion() {
  if (APP_COMMIT === 'dev') return;
  try {
    const v = await api<{ version: string; commit: string }>('/version');
    if (v.commit !== 'dev' && v.commit !== APP_COMMIT) offerReload();
  } catch {}
}

export function watchVersion() {
  const onVisible = () => document.visibilityState === 'visible' && void checkVersion();
  document.addEventListener('visibilitychange', onVisible);
  const t = setInterval(() => void checkVersion(), 30 * 60_000);
  void checkVersion();
  return () => (document.removeEventListener('visibilitychange', onVisible), clearInterval(t));
}
