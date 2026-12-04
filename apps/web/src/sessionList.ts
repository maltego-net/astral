// Логика боковой панели сессий без React: разделы списка, поиск, свёрнутые группы и режим на устройстве (KTD14).
import type { Session, SessionGroup } from './api.ts';

export const UNGROUPED = 'ungrouped';
const UNGROUPED_LIMIT = 10;
const COLLAPSED_KEY = 'kityz.sessions.collapsed';
const MODE_KEY = 'kityz.mode';

export type Mode = 'chat' | 'agents';
export interface SessionSection { id: string; group: SessionGroup | null; sessions: Session[] }
export interface SessionHit { session: Session; snippet: string | null }

/** Разделы: группы по position, последним — «Без группы»; сессия без существующей группы попадает туда же. */
export function groupSessions(sessions: readonly Session[], groups: readonly SessionGroup[]): SessionSection[] {
  const byDate = [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const known = new Set(groups.map((g) => g.id));
  return [
    ...[...groups].sort((a, b) => a.position - b.position).map((group) => ({ id: group.id, group, sessions: byDate.filter((s) => s.groupId === group.id) })),
    { id: UNGROUPED, group: null, sessions: byDate.filter((s) => !s.groupId || !known.has(s.groupId)) },
  ];
}

export const visibleUngrouped = (sessions: Session[], all: boolean) => (all ? sessions : sessions.slice(0, UNGROUPED_LIMIT));

/** Результаты поиска: совпадения названий на месте, затем найденное сервером по тексту. */
export function searchRows(sessions: readonly Session[], q: string, hits: readonly SessionHit[] | null): SessionHit[] {
  const needle = q.trim().toLowerCase();
  const titled = sessions.filter((s) => s.title.toLowerCase().includes(needle)).map((session) => ({ session, snippet: null }));
  const seen = new Set(titled.map((r) => r.session.id));
  return [...titled, ...(hits ?? []).filter((h) => !seen.has(h.session.id))];
}

export function readCollapsed(): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

export function writeCollapsed(collapsed: ReadonlySet<string>) {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
  } catch {}
}

export function readMode(): Mode {
  try {
    return localStorage.getItem(MODE_KEY) === 'chat' ? 'chat' : 'agents';
  } catch {
    return 'agents';
  }
}

export function writeMode(mode: Mode) {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {}
}

/** Открытие приложения (пустой адрес или start_url манифеста) ведёт в запомненный Chat; ссылка на конкретный экран важнее. */
export const opensChat = (hash: string) => readMode() === 'chat' && ['', '#', '#/', '#/team'].includes(hash);
