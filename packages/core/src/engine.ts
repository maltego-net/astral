import { z } from 'zod';
import { EngineId } from './ids.ts';

/** Состояние лимитов движка: ok → low → exhausted(resetAt) → ok (раздел 5.3). */
export const EngineHealth = z.strictObject({
  engine: EngineId,
  state: z.enum(['ok', 'low', 'exhausted']),
  resetAt: z.iso.datetime({ offset: true }).optional(),
  checkedAt: z.iso.datetime({ offset: true }),
});
export type EngineHealth = z.infer<typeof EngineHealth>;

/** Класс модели в persona.yaml; маппинг на конкретные модели — в конфиге. */
export const ModelTier = z.enum(['strong', 'medium', 'light']);
export type ModelTier = z.infer<typeof ModelTier>;
