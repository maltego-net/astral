// Handoff задачи (раздел 4.3): слой агента (write_handoff) + слой раннера (факты при остановке).
// Frontmatter собирает оркестратор — агент его не подделает. Весь handoff ≤ 48 КБ, режутся факты, а не Next.
import type { Task } from '@kityz/core';
import type { Handoff } from './db.ts';

export const HANDOFF_MAX = 48 * 1024;
export const REQUIRED_SECTIONS = ['Goal', 'Done', 'Next'] as const;

/** Агент мог прислать свой frontmatter — выбрасываем: его пишем мы. */
export const stripFrontmatter = (body: string) => body.replace(/^﻿?\s*---\r?\n[\s\S]*?\r?\n---\s*(\r?\n|$)/, '').trim();

/** Каких обязательных разделов (`## Goal` и т.д.) нет в теле. */
export function missingSections(body: string): string[] {
  return REQUIRED_SECTIONS.filter((s) => !new RegExp(`^##\\s+${s}\\s*$`, 'im').test(body));
}

/** Ветка задачи: `kityz/<8 символов id>-<slug заголовка>` (slug — латиница и цифры). */
export function branchFor(task: Pick<Task, 'id' | 'title'>): string {
  const slug = task.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  const id = task.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  return `kityz/${id}${slug ? `-${slug}` : ''}`;
}

/** base/head из строки фактов раннера `- branch: …, base: <sha>, head: <sha>`. */
const fromFacts = (facts: string | null, key: 'base' | 'head') => facts?.match(new RegExp(`\\b${key}: ([0-9a-f]{4,40})`))?.[1] ?? '';

/**
 * Обрезает факты под бюджет: сначала сам diff, потом список событий, потом хвост CLI, потом всё остальное с конца.
 * Разделы фактов начинаются с `### `.
 */
export function trimFacts(facts: string, budget: number): string {
  if (facts.length <= budget) return facts;
  const parts = facts.split(/\n(?=### )/);
  const order = [/^### Uncommitted diff\n/, /^### Last \d+ events/, /^### CLI output/, /^### Last agent message/];
  for (const re of order) {
    const i = parts.findIndex((p) => re.test(p));
    if (i < 0) continue;
    const over = parts.join('\n').length - budget;
    if (over <= 0) break;
    const p = parts[i]!;
    const title = p.split('\n')[0]!;
    const keep = Math.max(0, p.length - over - 80);
    parts[i] = keep > 200 ? `${p.slice(0, keep)}\n…(cut to fit the handoff limit)${p.includes('```') ? '\n```' : ''}` : `${title}\n(cut to fit the handoff limit)`;
  }
  const out = parts.join('\n');
  return out.length <= budget ? out : `${out.slice(0, Math.max(0, budget - 40))}\n…(cut to fit the handoff limit)`;
}

export interface HandoffParts {
  task: Pick<Task, 'id' | 'assignee' | 'branch'>;
  /** Последняя версия от агента (может не быть: лимит ударил до первого write_handoff). */
  agent: Handoff | null;
  /** Факты раннера последней остановки. */
  facts: string | null;
}

/** Собранный handoff: frontmatter + тело агента + `## Auto snapshot (runner)`. */
export function renderHandoff({ task, agent, facts }: HandoffParts): string {
  const front = [
    '---',
    `task: ${task.id}`,
    `agent: ${task.assignee}`,
    `engine: ${agent?.engine ?? ''}`,
    `job: ${agent?.jobId ?? ''}`,
    `version: ${agent?.version ?? 0}`,
    `updated: ${agent?.createdAt ?? ''}`,
    `branch: ${task.branch ?? ''}`,
    `base: ${fromFacts(facts, 'base')}`,
    `head: ${fromFacts(facts, 'head')}`,
    '---',
  ].join('\n');
  const body = agent ? stripFrontmatter(agent.content) : '## Goal\n(no handoff from the agent yet: rely on the runner snapshot below and on the task)';
  const head = `${front}\n${body}`;
  if (!facts) return head.slice(0, HANDOFF_MAX);
  const title = '\n\n## Auto snapshot (runner)\n';
  return `${head}${title}${trimFacts(facts, HANDOFF_MAX - head.length - title.length)}`;
}
