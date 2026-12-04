// Состояние острова в вебе (шаг 4.6): загрузки с прогрессом, итоги, composer, open / drop. Вне React — подписка useIsland().
import { useSyncExternalStore } from 'react';
import { ATTACH, preflight } from '@kityz/core';
import { api, getToken } from '../api.ts';
import { feed } from '../cats/catStore.ts';
import type { Notice, Stage, Transfer } from './model.ts';

/** Вложение, как его отдаёт оркестратор (черновик до Send). */
export interface Draft {
  id: string;
  agentId: string;
  name: string;
  origName: string;
  size: number;
  mime: string;
  status: string;
  taskId: string | null;
  previewUrl?: string;
  sha256?: string;
}
export interface Composer {
  agent: string;
  files: Draft[];
  /** Исходные File — для «Keep metadata»: перезагрузить без очистки. */
  originals: Map<string, File>;
}
interface State {
  open: boolean;
  /** Открыт наведением (уходит вместе с курсором) или кликом (держится). */
  openedBy: 'hover' | 'click' | null;
  dragging: boolean;
  transfers: Transfer[];
  notice: Notice | null;
  composer: Composer | null;
}

let s: State = { open: false, openedBy: null, dragging: false, transfers: [], notice: null, composer: null };
let ver = 0;
const subs = new Set<() => void>();
const emit = () => (ver++, subs.forEach((f) => f()));
const set = (p: Partial<State>) => ((s = { ...s, ...p }), emit());
export const island = () => s;
export const useIsland = () => useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => ver);

/**
 * Веб-приложение: файлы для агента собираются прямо в поле чата (плашки над вводом), без окна-composer'а острова —
 * giveFiles открывает чат этого агента. Десктоп-остров (отдельное окно без чатов) оставляет окно.
 */
let inline = false;
export const useInlineComposer = () => void (inline = true);
function showComposer(agent: string, composer: Composer) {
  if (!inline) return set({ composer, open: true, openedBy: 'click' });
  set({ composer });
  if (location.hash !== `#/chat/${agent}`) location.hash = `#/chat/${agent}`;
}

const NOTICE_MS = 3_000;
export function notify(text: string, tone: Notice['tone'] = 'ok') {
  set({ notice: { text, tone, until: Date.now() + NOTICE_MS } });
  setTimeout(emit, NOTICE_MS + 50);
}
export const openIsland = (by: 'hover' | 'click' = 'click') => set({ open: true, openedBy: by });
export const closeIsland = () => set({ open: false, openedBy: null });
export const setDragging = (dragging: boolean) => s.dragging !== dragging && set({ dragging });

const patch = (id: string, p: Partial<Transfer>) => set({ transfers: s.transfers.map((t) => (t.id === id ? { ...t, ...p } : t)) });
const dropTransfer = (id: string) => setTimeout(() => set({ transfers: s.transfers.filter((t) => t.id !== id) }), 1_200);

/** Загрузка с прогрессом: у fetch нет upload.onprogress, у XHR есть. */
export function upload(agent: string, file: File, keepMeta: boolean, onProgress: (p: number) => void): Promise<Draft> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', '/api/attachments');
    x.setRequestHeader('authorization', `Bearer ${getToken() ?? ''}`);
    x.setRequestHeader('content-type', 'application/octet-stream');
    x.setRequestHeader('x-agent', agent);
    x.setRequestHeader('x-filename', encodeURIComponent(file.name));
    if (keepMeta) x.setRequestHeader('x-keep-meta', '1');
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => {
      let body: { error?: string } = {};
      try {
        body = JSON.parse(x.responseText) as typeof body;
      } catch {}
      if (x.status === 201) resolve(body as Draft);
      else reject(new Error(body.error ?? `upload failed (${x.status})`));
    };
    x.onerror = () => reject(new Error('network error, the file was not sent'));
    x.send(file);
  });
}

/** Быстрый отказ на клиенте; источник правды — сервер. */
export function checkFiles(files: readonly File[], folders = false): string | null {
  if (folders) return "Folders aren't supported";
  if (!files.length) return null;
  if (files.length > ATTACH.maxFiles) return `Up to ${ATTACH.maxFiles} files at once`;
  for (const f of files) {
    const why = preflight(f.name, f.size);
    if (why) return why;
  }
  return null;
}

/**
 * Файлы агенту: кот ловит и убегает (catch → carry), пока идёт загрузка; вернулся — открывается composer.
 * Ничего не запускается до Send (D4): без Send файл остаётся черновиком (Inbox).
 */
export async function giveFiles(agent: string, files: readonly File[], dir: 1 | -1 = 1, folders = false) {
  feed(agent, { t: 'dragOver', on: false });
  setDragging(false);
  const why = checkFiles(files, folders);
  if (why) {
    feed(agent, { t: 'reject' });
    return notify(`Rejected: ${why}`, 'bad');
  }
  if (!files.length) return;
  feed(agent, { t: 'drop', dir });
  const drafts: Draft[] = [];
  const originals = new Map<string, File>();
  for (const f of files) {
    const t: Transfer = { id: crypto.randomUUID(), agent, name: f.name, stage: 'uploading', progress: 0 };
    set({ transfers: [...s.transfers, t] });
    try {
      const d = await upload(agent, f, false, (p) => patch(t.id, { progress: p, stage: (p >= 1 ? 'checking' : 'uploading') satisfies Stage }));
      patch(t.id, { stage: 'ready', progress: 1 });
      drafts.push(d);
      originals.set(d.id, f);
    } catch (e) {
      patch(t.id, { stage: 'error' });
      notify(`Rejected: ${(e as Error).message}`, 'bad');
    }
    dropTransfer(t.id);
  }
  feed(agent, { t: 'uploadResult', ok: drafts.length > 0 });
  if (!drafts.length) return;
  const same = s.composer?.agent === agent;
  showComposer(agent, { agent, files: [...(same ? s.composer!.files : []), ...drafts], originals: new Map([...(same ? s.composer!.originals : []), ...originals]) });
}

/** Черновики из Inbox — снова в composer. */
export const resumeDrafts = (agent: string, files: Draft[]) => showComposer(agent, { agent, files, originals: new Map() });
/** Закрыть без Send: файлы остаются черновиками (7 дней). */
export const closeComposer = () => set({ composer: null, open: false, openedBy: null });
export function removeDraft(id: string) {
  void api(`/attachments/${id}`, { method: 'DELETE' }).catch(() => {});
  if (s.composer) set({ composer: { ...s.composer, files: s.composer.files.filter((f) => f.id !== id) } });
}

/** Отправленные мной вложения: когда раннер подтвердит доставку — notice. */
export const awaitingDelivery = new Map<string, string>();

export async function sendComposer(text: string, target: 'chat' | 'task' | 'active', keepMeta: boolean, agentName: string, chat: string | null = null) {
  const c = s.composer;
  if (!c?.files.length) return;
  let ids = c.files.map((f) => f.id);
  // «Keep metadata»: перезагрузить исходники без очистки, очищенные черновики — прочь
  if (keepMeta && c.files.every((f) => c.originals.has(f.id))) {
    const fresh = await Promise.all(c.files.map((f) => upload(c.agent, c.originals.get(f.id)!, true, () => {})));
    c.files.forEach((f) => void api(`/attachments/${f.id}`, { method: 'DELETE' }).catch(() => {}));
    ids = fresh.map((f) => f.id);
  }
  await api('/attachments/send', { method: 'POST', body: { ids, agent: c.agent, text, target, ...(chat && { chat }) } });
  for (const [i, id] of ids.entries()) awaitingDelivery.set(id, `${agentName} · ${c.files[i]?.name ?? 'file'}`);
  set({ composer: null, open: false, openedBy: null });
  if (!inline) notify(target === 'active' ? `Sent to ${agentName}, delivering now` : `Sent to ${agentName}`);
}
