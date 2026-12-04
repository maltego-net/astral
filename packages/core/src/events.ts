import { z } from 'zod';
import { EngineId, EntityId } from './ids.ts';

/**
 * Нормализованные события агента (раздел 5.4 PROJECT.md).
 * Адаптеры Claude и Codex переводят свой поток в эти события;
 * дальше их используют и оркестратор, и анимации котов.
 */
export const AgentEvent = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('started'), sessionId: z.string().optional() }),
  z.strictObject({ type: z.literal('thinking') }),
  z.strictObject({ type: z.literal('reading'), path: z.string().optional() }),
  z.strictObject({ type: z.literal('editing'), path: z.string().optional() }),
  z.strictObject({ type: z.literal('running'), command: z.string().optional() }),
  z.strictObject({ type: z.literal('needs_approval'), action: z.string() }),
  z.strictObject({ type: z.literal('waiting_for_user'), question: z.string() }),
  z.strictObject({ type: z.literal('message'), text: z.string() }),
  z.strictObject({ type: z.literal('limit_reached'), resetAt: z.iso.datetime({ offset: true }).optional() }),
  /** CLI предупредил о приближении к лимиту (claude: rate_limit_event allowed_warning) — движок `low`. */
  z.strictObject({ type: z.literal('limit_warning'), resetAt: z.iso.datetime({ offset: true }).optional() }),
  /** Задача продолжается на другом движке (или том же после сброса): кот отряхивается, ошейник меняет цвет. */
  z.strictObject({ type: z.literal('engine_switched'), from: EngineId, to: EngineId, reason: z.string() }),
  z.strictObject({ type: z.literal('error'), message: z.string() }),
  z.strictObject({ type: z.literal('done'), summary: z.string() }),
  /**
   * 6.5: что движок сам сообщил об итоге запуска — Claude: `usage` и `total_cost_usd` из `result`, Codex: `usage` из
   * `turn.completed`. Нет данных — нет события; без разбора текста. Стоимость по подписке — «эквивалент API», не трата.
   */
  z.strictObject({
    type: z.literal('usage'),
    input: z.number().int().nonnegative().optional(),
    output: z.number().int().nonnegative().optional(),
    cacheRead: z.number().int().nonnegative().optional(),
    costUsd: z.number().nonnegative().optional(),
  }),
]);
export type AgentEvent = z.infer<typeof AgentEvent>;
export type AgentEventType = AgentEvent['type'];

/** Событие в конверте: к какому запуску относится и в каком порядке пришло. */
export const JobEvent = z.strictObject({
  jobId: EntityId,
  seq: z.number().int().nonnegative(),
  at: z.iso.datetime({ offset: true }),
  event: AgentEvent,
});
export type JobEvent = z.infer<typeof JobEvent>;
