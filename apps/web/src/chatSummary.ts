// Непрочитанное по чатам агентов (общий и по темам): одна сводка с сервера для боковой панели и полоски чатов.
// Обновляется на каждом новом сообщении и после «прочитано»; отметка хранится на сервере — общая для телефона и ПК.
import { useEffect } from 'react';
import { api, useApi, useLive } from './api.ts';

export interface ChatSummary {
  agent: string;
  unread: number;
  chats: { id: string; name: string; unread: number }[];
}
const READ = 'astral:chats-read';

export function useChatSummary() {
  const { data, reload } = useApi<ChatSummary[]>('/chats/summary');
  useLive((d) => d.type === 'message.created' && d.data.author !== 'me' && reload());
  useEffect(() => {
    addEventListener(READ, reload);
    return () => removeEventListener(READ, reload);
  }, [reload]);
  return data;
}

/** Список чатов изменился (создан, переименован, убран) — сводку перечитать. */
export const chatsChanged = () => dispatchEvent(new Event(READ));

/** Открытый чат прочитан (только когда вкладка видна). */
export function markRead(thread: string) {
  if (document.visibilityState !== 'visible') return;
  void api('/chats/read', { method: 'POST', body: { thread } }).then(() => dispatchEvent(new Event(READ)), () => {});
}
