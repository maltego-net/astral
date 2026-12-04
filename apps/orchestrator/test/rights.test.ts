// Матрица прав по ролям: каждый инструмент × каждая роль, send_to, create_task_for, execute; фильтр секретов.
import { describe, expect, it } from 'vitest';
import { AGENT_IDS, ROLE_TOOLS, TEAM_TOOL_NAMES, type AgentId, type Persona } from '@kityz/core';
import { findSecret, toolDenied } from '../src/rights.ts';

const persona = (id: AgentId): Persona =>
  ({ id, name: id, role: id, personality: '', instructions: '', engines: { preferred: 'claude', fallback: null }, model_tier: 'medium', permissions: { workdir: 'none', can_push: false, needs_approval: [] }, memory_dir: `AI/Agents/${id}`, sprite: '', alerts: [], budget: { max_turns_per_task: 1, max_messages_to_agents_per_task: 1 } }) as Persona;

const ARGS = { send_message: { to: 'me' }, create_task: { assignee: 'me' } } as Record<string, Record<string, unknown>>;

describe('права по ролям', () => {
  it.each(AGENT_IDS.flatMap((id) => TEAM_TOOL_NAMES.map((tool) => [id, tool] as const)))('%s × %s', (id, tool) => {
    const allowed = ROLE_TOOLS[id].allow.includes(tool);
    // аргументы, которые роль точно может (или не может) — проверяем именно allow
    const args = tool === 'send_message' ? { to: ROLE_TOOLS[id].send_to.includes('any') ? 'me' : ROLE_TOOLS[id].send_to[0] } : tool === 'create_task' ? { assignee: id } : (ARGS[tool] ?? {});
    const why = toolDenied(persona(id), tool, args);
    if (allowed && !(tool === 'create_task' && !ROLE_TOOLS[id].create_task_for.some((k) => k === 'self' || k === 'any'))) expect(why).toBeNull();
    if (!allowed) expect(why).toMatch(/is not allowed/);
  });

  it('handoff только у ролей с кодом', () => {
    expect(AGENT_IDS.filter((id) => ROLE_TOOLS[id].allow.includes('write_handoff'))).toEqual(['lead', 'dev', 'design', 'sec']);
  });

  it.each([
    ['dev', 'lead', true],
    ['dev', 'team', true],
    ['dev', 'me', true],
    ['dev', 'life', false],
    ['life', 'lead', true],
    ['life', 'team', false],
    ['life', 'dev', false],
    ['sec', 'team', true],
    ['lead', 'life', true],
    ['acc', 'dev', false],
  ] as const)('send_to: %s → %s = %s', (from, to, ok) => {
    const why = toolDenied(persona(from), 'send_message', { to });
    if (ok) expect(why).toBeNull();
    else expect(why).toMatch(/cannot send messages/);
  });

  it.each([
    ['dev', 'dev', true],
    ['dev', 'me', false],
    ['dev', 'life', false],
    ['life', 'me', true],
    ['life', 'life', false],
    ['sec', 'lead', true],
    ['sec', 'me', true],
    ['sec', 'dev', false],
    ['lead', 'dev', true],
    ['legal', 'me', false], // Legal задач не ставит — только предлагает сроки (5.6)
  ] as const)('create_task_for: %s → %s = %s', (from, assignee, ok) => {
    const why = toolDenied(persona(from), 'create_task', { assignee });
    if (ok) expect(why).toBeNull();
    else expect(why).toMatch(/cannot create tasks/);
  });

  it('класс A: push_branch просят dev и design; sec — нет', () => {
    expect(toolDenied(persona('dev'), 'request_approval', { execute: 'push_branch' })).toBeNull();
    expect(toolDenied(persona('sec'), 'request_approval', { execute: 'push_branch' })).toMatch(/cannot request execute/);
    expect(toolDenied(persona('sec'), 'request_approval', {})).toBeNull();
  });

  it('блок tools: в persona.yaml перекрывает права роли', () => {
    const p = { ...persona('life'), tools: { ...ROLE_TOOLS.life, allow: ['ask_boss' as const] } };
    expect(toolDenied(p, 'create_task', { assignee: 'me' })).toMatch(/not allowed/);
  });
});

describe('фильтр секретов', () => {
  it.each([
    ['ghp_' + 'a'.repeat(36), 'GitHub token'],
    ['key sk-ant-api03-' + 'x'.repeat(30), 'API key (sk-…)'],
    ['AKIA' + 'ABCDEFGHIJKLMNOP', 'AWS access key'], // склеиваем, чтобы gitleaks не принял тест за ключ
    ['-----BEGIN OPENSSH PRIVATE KEY-----', 'private key'],
    ['db password: hunter2hunter2', 'password or secret'],
    ['пароль = qwerty123', 'password or secret'],
  ])('%s → %s', (text, kind) => expect(findSecret(text)).toBe(kind));

  it('обычные факты проходят', () => {
    expect(findSecret('Tests run with npm test; the token budget is small')).toBeNull();
    expect(findSecret('Владелец предпочитает короткие коммиты')).toBeNull();
  });
});
