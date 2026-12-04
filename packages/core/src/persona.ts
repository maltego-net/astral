import { z } from 'zod';
import { AgentId, EngineId } from './ids.ts';
import { ModelTier } from './engine.ts';
import { ROLE_TOOLS, ToolsPolicy } from './team.ts';
import { VaultPolicy } from './vault.ts';
import { BrowserPolicy } from './browser.ts';
import { MemoryPolicy } from './memory.ts';

/** Действия, которые всегда требуют моего одобрения (раздел 11). */
export const ApprovalAction = z.enum(['push', 'deploy', 'delete', 'send_email', 'spend_money', 'outside_workdir', 'network']);
export type ApprovalAction = z.infer<typeof ApprovalAction>;

export const AlertKind = z.enum(['task_done', 'tests_failed', 'blocked', 'needs_decision', 'reminder', 'deadline', 'briefing']);
export type AlertKind = z.infer<typeof AlertKind>;

/** Содержимое agents/<id>/persona.yaml (раздел 4.1). */
export const Persona = z.strictObject({
  id: AgentId,
  name: z.string().min(1),
  role: z.string().min(1),
  personality: z.string(),
  /** Путь к instructions.md относительно корня репозитория. */
  instructions: z.string(),
  engines: z.strictObject({
    preferred: EngineId,
    fallback: EngineId.nullable(),
  }),
  model_tier: ModelTier,
  permissions: z.strictObject({
    /**
     * Рабочая копия: worktree — свой клон задачи, коммиты импортирует раннер; ephemeral — временный клон, можно тесты,
     * результат выбрасывается; readonly — временный клон без записи. Задача может только ужесточить режим.
     */
    workdir: z.enum(['worktree', 'ephemeral', 'readonly', 'vault-only', 'none']),
    can_push: z.boolean(),
    needs_approval: z.array(ApprovalAction),
  }),
  /** Папка памяти агента внутри vault (например `AI/Agents/dev`). */
  memory_dir: z.string(),
  sprite: z.string(),
  alerts: z.array(AlertKind),
  budget: z.strictObject({
    max_turns_per_task: z.number().int().positive(),
    max_messages_to_agents_per_task: z.number().int().nonnegative(),
  }),
  /** Права на инструменты команды; нет блока — права роли из ROLE_TOOLS. */
  tools: ToolsPolicy.optional(),
  /** Права на зоны vault (5.1): read / write (без одобрения) / append (`logs:Money Log`) / propose (через одобрение с diff). Нет блока — vault недоступен. */
  vault: VaultPolicy.optional(),
  /** Робот-браузер (6.2): сайты и лимиты на задачу. Нет блока — браузера нет, даже если инструменты в tools. */
  browser: BrowserPolicy.optional(),
  /** Память (6.4): блок в промпте, бюджет, общая память команды. Нет блока — значения по умолчанию. */
  memory: MemoryPolicy.optional(),
});
export type Persona = z.infer<typeof Persona>;

export const toolsOf = (p: Persona): ToolsPolicy => p.tools ?? ROLE_TOOLS[p.id];
