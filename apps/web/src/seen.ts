// «Пока тебя не было» для Home: когда этот браузер последний раз был активен до текущего захода.
// localStorage — только удобство одного браузера; нет доступа (приватный режим) — последние 12 часов.
const KEY = 'astral.seenAt';
const FALLBACK_MS = 12 * 3_600_000;
const read = (): number | null => {
  try {
    const v = Number(localStorage.getItem(KEY));
    return v > 0 ? v : null;
  } catch {
    return null;
  }
};
const touch = () => {
  try {
    localStorage.setItem(KEY, String(Date.now()));
  } catch {}
};

/** Граница «ночи» для этого захода: фиксируется при первом вызове (до первой отметки), дальше не двигается. */
let since: number | null = null;
export const overnightSince = () => (since ??= read() ?? Date.now() - FALLBACK_MS);

/** Отмечать активность, пока вкладка видна: раз в минуту и при уходе со страницы. */
export function trackSeen(): () => void {
  overnightSince();
  touch();
  const t = setInterval(() => document.visibilityState === 'visible' && touch(), 60_000);
  const hide = () => document.visibilityState === 'hidden' && touch();
  document.addEventListener('visibilitychange', hide);
  return () => (clearInterval(t), document.removeEventListener('visibilitychange', hide));
}
