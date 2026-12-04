import { describe, expect, it } from 'vitest';
import { NewTask, Persona } from '../src/index.ts';

describe('Persona', () => {
  it('принимает пример из PROJECT.md 4.1', () => {
    const kevin = {
      id: 'dev',
      name: 'Dev',
      role: 'Девелопер',
      personality: 'Спокойный, пишет коротко, любит тесты',
      instructions: 'agents/dev/instructions.md',
      engines: { preferred: 'claude', fallback: 'codex' },
      model_tier: 'strong',
      permissions: { workdir: 'worktree', can_push: false, needs_approval: ['push', 'deploy', 'delete'] },
      memory_dir: 'AI/Agents/dev',
      sprite: 'cats/kevin',
      alerts: ['task_done', 'tests_failed', 'blocked', 'needs_decision'],
      budget: { max_turns_per_task: 40, max_messages_to_agents_per_task: 10 },
    };
    expect(Persona.safeParse(kevin).success).toBe(true);
    expect(Persona.safeParse({ ...kevin, id: 'hacker' }).success).toBe(false);
  });
});

describe('NewTask', () => {
  it('исполнитель — я или агент', () => {
    expect(NewTask.safeParse({ title: 'Купить корм', assignee: 'me' }).success).toBe(true);
    expect(NewTask.safeParse({ title: 'Тесты', assignee: 'dev' }).success).toBe(true);
    expect(NewTask.safeParse({ title: 'x', assignee: 'bob' }).success).toBe(false);
  });
});
