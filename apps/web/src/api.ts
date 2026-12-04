// REST оркестратора через /api, токен приложения в localStorage, живые дельты по WebSocket /ui.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AgentEvent } from '@kityz/core';
import type { CelebrationMsg } from '@kityz/sprites';
import type { AgentView } from '@kityz/orchestrator/app';
import type { Job, Machine, Message, Session, SessionGroup, SessionMessage } from '@kityz/orchestrator/db';
import type { EngineView, QueueItem } from '@kityz/orchestrator/dispatcher';
import type { Approval, Reminder, Task } from '@kityz/core';

export type { AgentView, EngineView, Job, Machine, Message, QueueItem, Session, SessionGroup, SessionMessage, Task };

// ---- токен ----

const KEY = 'kityz.appToken';
const tokenListeners = new Set<() => void>();
export function getToken(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}
export function setToken(t: string | null) {
  try {
    if (t) localStorage.setItem(KEY, t);
    else localStorage.removeItem(KEY);
  } catch {
    // приватный режим: токен проживёт до перезагрузки
  }
  tokenListeners.forEach((f) => f());
}
export const useToken = () =>
  useSyncExternalStore(
    (f) => (tokenListeners.add(f), () => void tokenListeners.delete(f)),
    getToken,
  );

// ---- транспорт (4.8) ----
// Веб ходит в оркестратор сам (fetch + WebSocket); десктоп подменяет транспорт на invoke в Rust,
// где живут токен и сеть. Всё остальное (api, useLive, остров) про транспорт не знает.

export interface LiveHandlers {
  open(): void;
  message(d: Delta): void;
  close(): void;
}
export interface Transport {
  request(method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }>;
  /** Одно соединение; после close() транспорт больше не зовёт обработчики — переподключает api.ts. */
  live(h: LiveHandlers): Promise<void>;
  /** Есть чем авторизоваться; нет — live не переподключается до входа. */
  authed(): boolean;
}

export const fetchTransport: Transport = {
  async request(method, path, body) {
    const req: RequestInit = { method, headers: { authorization: `Bearer ${getToken() ?? ''}` } };
    if (body !== undefined) {
      req.headers = { ...req.headers, 'content-type': 'application/json' };
      req.body = JSON.stringify(body);
    }
    const res = await fetch(`/api${path}`, req);
    return { status: res.status, data: await res.json().catch(() => ({})) };
  },
  async live(h) {
    const { ticket } = await api<{ ticket: string }>('/ui/ticket', { method: 'POST' });
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ui?ticket=${encodeURIComponent(ticket)}`);
    ws.onopen = h.open;
    ws.onmessage = (e) => h.message(JSON.parse(String(e.data)) as Delta);
    ws.onclose = h.close;
  },
  authed: () => !!getToken(),
};

let transport = fetchTransport;
/** Вызывать до первого запроса и startLive(). */
export const setTransport = (t: Transport) => void (transport = t);

// ---- REST ----

/** Ошибка REST: status и тело ответа (нет status — сеть). */
export type ApiError = Error & { status?: number; data?: Record<string, unknown> };

/** POST в пути: тот же адрес и то же тело, пока нет ответа, — это повторное нажатие, а не второе действие. */
const posting = new Map<string, Promise<unknown>>();

export function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  // без тела не склеиваем: так берут одноразовые билеты, каждому нужен свой
  if (init.method !== 'POST' || init.body === undefined) return send<T>(path, init);
  const key = `${path} ${JSON.stringify(init.body)}`;
  let sent = posting.get(key) as Promise<T> | undefined;
  if (!sent) posting.set(key, (sent = send<T>(path, init).finally(() => posting.delete(key))));
  return sent;
}

async function send<T>(path: string, init: { method?: string; body?: unknown }): Promise<T> {
  const { status, data } = await transport.request(init.method ?? 'GET', path, init.body);
  if (status === 401) {
    setToken(null); // неверный токен — обратно на экран входа
    throw new Error('unauthorized');
  }
  // status и тело — для 409 (слияние заметок, «Note exists»); сетевой сбой — без status
  if (status < 200 || status >= 300) throw Object.assign(new Error((data as { error?: string } | null)?.error ?? `HTTP ${status}`), { status, data });
  return data as T;
}

/** REST-снимок экрана; перезапрашивается при смене пути и после переподключения WebSocket. */
/** `track` вызывается при старте запроса; вернувшаяся функция правит снимок перед записью (например, доигрывает живые дельты). */
export function useApi<T>(path: string | null, track?: () => (d: T) => T) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const reload = useCallback(() => {
    const n = ++latest.current; // пишет только последний запрос: поздний ответ на старый путь отбрасывается
    if (!path) return;
    const fix = track?.();
    api<T>(path).then(
      (d) => n === latest.current && (setData(fix ? fix(d) : d), setError(null)),
      (e: Error) => n === latest.current && setError(e.message),
    );
  }, [path]);
  useEffect(reload, [reload]);
  useReconnect(reload);
  return { data, setData, error, reload };
}

// ---- живые обновления ----

/** Срок от Legal (5.6): карточка в Inbox. */
export type Deadline = import('@kityz/orchestrator/db').DeadlineProposal & { hash: string; documentName: string | null };

export type Delta =
  | { type: 'job.event'; data: { jobId: string; seq: number; at: string; event: AgentEvent } }
  | { type: 'job.updated'; data: Job }
  | { type: 'task.updated'; data: Task }
  | { type: 'message.created'; data: Message }
  | { type: 'agent.updated'; data: AgentView }
  | { type: 'machine.updated'; data: Machine }
  | { type: 'reminder.updated'; data: Reminder }
  | { type: 'approval.updated'; data: Approval }
  | { type: 'session.updated'; data: Session }
  | { type: 'session.deleted'; data: { id: string } }
  | { type: 'session.message'; data: SessionMessage }
  | { type: 'groups.updated'; data: SessionGroup[] }
  | { type: 'engine.updated'; data: EngineView[] }
  | { type: 'queue.updated'; data: QueueItem[] }
  | { type: 'control.updated'; data: { paused: boolean } }
  | { type: 'celebrate'; data: CelebrationMsg }
  | { type: 'easter_egg'; data: { kind: 'parade' } }
  | { type: 'todo.updated'; data: unknown }
  | { type: 'calendar.updated'; data: { from: string; to: string } }
  | { type: 'calendar.source.updated'; data: unknown }
  | { type: 'vault.changed'; data: { path: string; hash: string | null } }
  | { type: 'vault.proposal.updated'; data: unknown }
  | { type: 'vault.sync'; data: unknown }
  | { type: 'settings.updated'; data: unknown }
  | { type: 'brief.updated'; data: unknown }
  | { type: 'deadline.updated'; data: Deadline }
  | { type: 'money.updated'; data: unknown }
  | { type: 'attachment.updated'; data: { id: string; agentId: string; name: string; status: string; taskId: string | null; error?: string } }
  | { type: 'browser.updated'; data: unknown }
  | { type: 'memory.updated'; data: { scope: string } }
  | { type: 'activity.recomputed'; data: { computedAt: string | null; backfill: { done: number; total: number } | null } }
  | { type: 'alert.opened'; data: unknown }
  | { type: 'alert.resolved'; data: unknown };

const deltaListeners = new Set<(d: Delta) => void>();
const reconnectListeners = new Set<() => void>();
const statusListeners = new Set<() => void>();
let connected = false;
let running = false;
let attempt = 0;
let everConnected = false;

const setConnected = (v: boolean) => {
  connected = v;
  statusListeners.forEach((f) => f());
};

/** Держит соединение /ui: билет по REST → WebSocket; при обрыве — переподключение с паузой. */
export function startLive() {
  if (running) return;
  running = true;
  void connect();
}

async function connect() {
  try {
    await transport.live({
      open() {
        attempt = 0;
        setConnected(true);
        // после обрыва состояние не восстанавливаем по WS — экраны перезапрашивают REST-снимок
        if (everConnected) reconnectListeners.forEach((f) => f());
        everConnected = true;
      },
      message: (d) => deltaListeners.forEach((f) => f(d)),
      close() {
        setConnected(false);
        retry();
      },
    });
  } catch {
    retry();
  }
}

function retry() {
  if (!transport.authed()) {
    running = false; // вышли — не стучимся; startLive() после входа
    return;
  }
  setTimeout(() => void connect(), Math.min(30_000, 1_000 * 2 ** attempt++));
}

export function useLive(fn: (d: Delta) => void) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const f = (d: Delta) => ref.current(d);
    deltaListeners.add(f);
    return () => void deltaListeners.delete(f);
  }, []);
}

export function useReconnect(fn: () => void) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const f = () => ref.current();
    reconnectListeners.add(f);
    return () => void reconnectListeners.delete(f);
  }, []);
}

export const useConnected = () =>
  useSyncExternalStore(
    (f) => (statusListeners.add(f), () => void statusListeners.delete(f)),
    () => connected,
  );

/** Список с заменой элемента по id (или добавлением в конец). */
export const upsert = <T extends { id: string }>(list: readonly T[] | null, item: T): T[] | null =>
  list && (list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item]);
