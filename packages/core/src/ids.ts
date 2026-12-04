import { z } from 'zod';

/** Агенты команды (раздел 6 PROJECT.md). */
export const AGENT_IDS = ['lead', 'dev', 'design', 'sec', 'life', 'legal', 'acc', 'tutor'] as const;
export const AgentId = z.enum(AGENT_IDS);
export type AgentId = z.infer<typeof AgentId>;

/** Движки. */
export const ENGINE_IDS = ['claude', 'codex'] as const;
export const EngineId = z.enum(ENGINE_IDS);
export type EngineId = z.infer<typeof EngineId>;

/** Исполнитель задачи: я или агент. Мои todo и задачи агентов живут в одной таблице. */
export const Assignee = z.union([z.literal('me'), AgentId]);
export type Assignee = z.infer<typeof Assignee>;

/** Машина, на которой работает раннер: `server`, `home-pc`, `work-pc`… */
export const MachineId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/, 'lowercase, digits, dashes, 2-32 chars');
export type MachineId = z.infer<typeof MachineId>;

/**
 * Короткие id сущностей (задачи, запуски). Генерирует оркестратор (UUID).
 * Только безопасные символы: раннер кладёт jobId в путь (`worktrees/<jobId>`) и в имя git-ветки,
 * поэтому `../`, слеши и пробелы не проходят уже на уровне схемы.
 */
export const EntityId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'letters, digits, _ and -, up to 64 chars');
export type EntityId = z.infer<typeof EntityId>;
