// Права агента на инструменты команды (`tools:` в persona.yaml), режим рабочей копии и фильтр секретов для памяти.
import { toolsOf, type Persona, type Task, type TeamToolName } from '@kityz/core';

const STRICTNESS = ['worktree', 'ephemeral', 'readonly'] as const;
export type Workdir = (typeof STRICTNESS)[number] | 'scratch';

/**
 * Рабочая копия запуска: режим персоны, задача может его только ужесточить (ревью — ephemeral).
 * Без репо — scratch; vault-only / none с репо — readonly.
 */
export function workdirFor(p: Persona, task: Pick<Task, 'target' | 'kind'>): Workdir {
  if (!task.target) return 'scratch';
  const own = p.permissions.workdir;
  const persona = (STRICTNESS as readonly string[]).includes(own) ? (own as (typeof STRICTNESS)[number]) : 'readonly';
  const wanted = task.kind === 'review' ? 'ephemeral' : 'worktree';
  return STRICTNESS[Math.max(STRICTNESS.indexOf(persona), STRICTNESS.indexOf(wanted))]!;
}

/** Почему агенту нельзя этот вызов; null — можно. Проверяет только права роли, не лимиты. */
export function toolDenied(p: Persona, tool: TeamToolName, args: Record<string, unknown>): string | null {
  const t = toolsOf(p);
  if (!t.allow.includes(tool)) return `${tool} is not allowed for ${p.name} (${p.id})`;
  const any = (list: readonly string[], v: string) => list.includes('any') || list.includes(v);
  if (tool === 'send_message') {
    const to = String(args.to);
    if (!any(t.send_to, to)) return `${p.name} cannot send messages to "${to}" (allowed: ${t.send_to.join(', ')})`;
  }
  if (tool === 'create_task') {
    const who = String(args.assignee);
    const kind = who === p.id ? 'self' : who === 'me' || who === 'lead' ? who : null;
    if (!t.create_task_for.includes('any') && !(kind && t.create_task_for.includes(kind)))
      return `${p.name} cannot create tasks for "${who}" (allowed: ${t.create_task_for.join(', ') || 'nobody'})`;
  }
  if (tool === 'request_approval' && args.execute && !t.execute.includes(args.execute as 'push_branch'))
    return `${p.name} cannot request execute="${String(args.execute)}"`;
  return null;
}

// фильтр секретов общий с вебом (шаг 4.6: шаги агента в пилюле) — живёт в core
export { findSecret } from '@kityz/core';
