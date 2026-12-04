// Выбор движка и модели для запуска (раздел 5.2).
import { z } from 'zod';
import { EngineId, ModelTier, type Persona } from '@kityz/core';

/** `{"claude":{"strong":"sonnet"},"codex":{...}}`: класс модели → имя модели CLI. */
export const ModelMap = z.partialRecord(EngineId, z.partialRecord(ModelTier, z.string().min(1)));
export type ModelMap = z.infer<typeof ModelMap>;

/**
 * По умолчанию — без Opus: на Pro он быстро выедает 5-часовое окно.
 * Codex: имена моделей для ChatGPT-аккаунта не проверены — пусть CLI берёт свою по умолчанию.
 */
export const DEFAULT_MODEL_MAP: ModelMap = { claude: { strong: 'sonnet', medium: 'sonnet', light: 'haiku' } };

export const modelFor = (map: ModelMap, engine: EngineId, tier: Persona['model_tier']) => map[engine]?.[tier];
