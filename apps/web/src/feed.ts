import type { AgentEvent } from '@kityz/core';

export interface FeedItem {
  seq: number;
  at: string;
  event: AgentEvent;
}

/** Добавляет события в ленту: порядок по seq, повторы по seq игнорируются. Без изменений — тот же массив. */
export function addEvents(feed: readonly FeedItem[], items: readonly FeedItem[]): readonly FeedItem[] {
  const seen = new Set(feed.map((f) => f.seq));
  const fresh = items.filter((i) => !seen.has(i.seq) && seen.add(i.seq));
  return fresh.length ? [...feed, ...fresh].sort((a, b) => a.seq - b.seq) : feed;
}

/** Пользователь внизу списка (с запасом): тогда новые строки прокручивают вниз, иначе не дёргаем. */
export const isNearBottom = (el: { scrollHeight: number; scrollTop: number; clientHeight: number }, slack = 48) =>
  el.scrollHeight - el.scrollTop - el.clientHeight <= slack;
