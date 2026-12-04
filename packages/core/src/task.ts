import { z } from 'zod';
import { Assignee, EngineId, EntityId, MachineId } from './ids.ts';

/** proposed — подзадача из плана Felix, ждёт одобрения плана: в очередь не попадает. */
export const TaskStatus = z.enum(['proposed', 'backlog', 'in_progress', 'review', 'done', 'blocked', 'cancelled']);
export type TaskStatus = z.infer<typeof TaskStatus>;

/** epic — большая задача Felix с подзадачами; finding — находка аудита Barsik; review — запуск ревью (3.7); document_review — разбор документа Dave (5.6). */
export const TaskKind = z.enum(['task', 'epic', 'review', 'finding', 'document_review']);
export type TaskKind = z.infer<typeof TaskKind>;

export const TaskPriority = z.enum(['low', 'normal', 'high', 'urgent']);
export type TaskPriority = z.infer<typeof TaskPriority>;

/**
 * Где лежат файлы задачи. Задача привязана к машине:
 * задачи по проектам на ПК ждут, пока этот ПК подключится.
 * `null` — задаче не нужны файлы (например, личный todo или ответ в чате).
 */
export const TaskTarget = z.strictObject({
  machineId: MachineId,
  /** Абсолютный путь к репозиторию; должен быть внутри белого списка раннера. */
  repoPath: z.string().min(1),
});
export type TaskTarget = z.infer<typeof TaskTarget>;

export const Task = z.strictObject({
  id: EntityId,
  title: z.string().min(1).max(200),
  details: z.string().default(''),
  assignee: Assignee,
  kind: TaskKind,
  status: TaskStatus,
  priority: TaskPriority,
  /** Движок, если выбран вручную; иначе решает роутер. */
  engine: EngineId.nullable(),
  parentId: EntityId.nullable(),
  target: TaskTarget.nullable(),
  /** «Сильная» задача — повод для особой анимации (раздел 10.3). */
  strong: z.boolean(),
  /** Почему сильная (или пустой список); null — ещё не оценивали (шаг 4.5). */
  strongReasons: z.array(z.string()).nullable(),
  dueAt: z.iso.datetime({ offset: true }).nullable(),
  /** Отложенный старт с доски: встать в очередь не раньше этого момента; после старта — null. */
  startAt: z.iso.datetime({ offset: true }).nullable(),
  /** Ветка задачи (`kityz/<id>-<slug>`): все запуски задачи работают в одном worktree на ней. */
  branch: z.string().nullable(),
  /** «Липкий» движок начатой задачи: после переключения задача доделывается на нём. */
  currentEngine: EngineId.nullable(),
  engineSwitches: z.number().int().nonnegative(),
  /** Ждёт продолжения после этого запуска (упёрся в лимит). */
  continueFromJob: z.string().nullable(),
  /** Почему сейчас не идёт: ждёт сброса лимита, машина офлайн, checkpoint не прошёл. */
  blockedReason: z.string().nullable(),
  /** Кто поставил: 'me' (или null у старых задач) либо id агента, и в каком запуске. */
  createdBy: z.string().nullable(),
  createdInJob: z.string().nullable(),
  /** Запускается сама, когда готовы зависимости. Ставит только одобрение плана, не агенты. */
  autoRun: z.boolean(),
  /** Задачи, которые должны быть готовы (done / review) до старта этой. */
  dependsOn: z.array(EntityId),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type Task = z.infer<typeof Task>;

/** Что приходит из приложения при создании задачи; остальное заполняет оркестратор. */
export const NewTask = Task.pick({ title: true, assignee: true }).extend({
  details: z.string().optional(),
  kind: TaskKind.optional(),
  priority: TaskPriority.optional(),
  engine: EngineId.nullable().optional(),
  parentId: EntityId.nullable().optional(),
  target: TaskTarget.nullable().optional(),
  dueAt: z.iso.datetime({ offset: true }).nullable().optional(),
  startAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
export type NewTask = z.infer<typeof NewTask>;

/** Что можно поменять в задаче через PATCH. Хотя бы одно поле. */
export const TaskPatch = z
  .strictObject({
    title: Task.shape.title,
    details: z.string(),
    assignee: Assignee,
    status: TaskStatus,
    priority: TaskPriority,
    dueAt: z.iso.datetime({ offset: true }).nullable(),
    startAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .partial()
  .refine((p) => Object.keys(p).length > 0, 'empty patch');
export type TaskPatch = z.infer<typeof TaskPatch>;
