// AgentEvent → состояние агента словами. Та же машина состояний потом будет двигать анимации котов (раздел 10.2).
import type { AgentEvent } from '@kityz/core';
import type { AgentView } from './api.ts';

/** Настроение состояния: цвет точки сейчас, анимация кота на этапе 4. */
export type Tone = 'idle' | 'busy' | 'wait' | 'sleep' | 'ok' | 'bad';
export interface AgentState {
  text: string;
  tone: Tone;
}

const ENGINE_NAME = { claude: 'Claude', codex: 'Codex' } as const;

export const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** `working` — есть ли активный запуск; без событий это «начинает» или «свободен». */
export function agentState(e: AgentEvent | null | undefined, working = true): AgentState {
  if (!e) return working ? { text: 'starting', tone: 'busy' } : { text: 'free', tone: 'idle' };
  switch (e.type) {
    case 'started':
      return { text: 'starting', tone: 'busy' };
    case 'thinking':
      return { text: 'thinking', tone: 'busy' };
    case 'reading':
      return { text: e.path ? `reading ${e.path}` : 'reading', tone: 'busy' };
    case 'editing':
      return { text: e.path ? `editing ${e.path}` : 'editing', tone: 'busy' };
    case 'running':
      return { text: e.command ? `running ${e.command}` : 'running a command', tone: 'busy' };
    case 'needs_approval':
      return { text: `waiting for you: ${e.action}`, tone: 'wait' };
    case 'waiting_for_user':
      return { text: `waiting for you: ${e.question}`, tone: 'wait' };
    case 'message':
      return { text: 'writing', tone: 'busy' };
    case 'limit_reached':
      return { text: e.resetAt ? `asleep until ${hhmm(e.resetAt)}` : 'asleep: limit', tone: 'sleep' };
    case 'limit_warning':
      return { text: 'working, limit is close', tone: 'busy' };
    case 'engine_switched':
      // этап 4: кот отряхивается, ошейник меняет цвет
      return { text: `switching to ${ENGINE_NAME[e.to]}`, tone: 'busy' };
    case 'error':
      return { text: 'error', tone: 'bad' };
    case 'done':
      return { text: 'done', tone: 'ok' };
    case 'usage':
      return { text: 'finishing', tone: 'busy' };
  }
}

/** Агент сейчас: очередь («спит: Claude до 14:05», «queued: …») важнее последнего события; своё слово агента (update_status) — важнее всего. */
export function agentNow(a: AgentView): AgentState {
  const s = a.wait
    ? a.wait.code === 'engine_exhausted'
      ? { text: a.wait.text, tone: 'sleep' as const }
      : { text: `queued: ${a.wait.text}`, tone: 'wait' as const }
    : agentState(a.lastEvent?.event, a.state === 'working');
  return a.status?.text ? { ...s, text: a.status.text } : s;
}

/** Слово действия в ленте запуска (колонка слева от пути или текста): без значков и эмодзи. */
export const EVENT_VERB: Record<AgentEvent['type'], string> = {
  started: 'Started',
  thinking: 'Thinking',
  reading: 'Reading',
  editing: 'Editing',
  running: 'Running',
  needs_approval: 'Needs you',
  waiting_for_user: 'Asks you',
  message: 'Says',
  limit_reached: 'Limit',
  limit_warning: 'Limit close',
  engine_switched: 'Switched',
  error: 'Error',
  done: 'Done',
  usage: 'Usage',
};

/** Текст строки в ленте: путь, команда или сообщение. */
export function eventText(e: AgentEvent): string {
  switch (e.type) {
    case 'started':
      return 'started';
    case 'thinking':
      return 'thinking';
    case 'reading':
    case 'editing':
      return e.path ?? '';
    case 'running':
      return e.command ?? '';
    case 'needs_approval':
      return e.action;
    case 'waiting_for_user':
      return e.question;
    case 'message':
      return e.text;
    case 'limit_reached':
      return e.resetAt ? `limit until ${hhmm(e.resetAt)}` : 'limit';
    case 'limit_warning':
      return e.resetAt ? `limit is close, resets at ${hhmm(e.resetAt)}` : 'limit is close';
    case 'engine_switched':
      return `${ENGINE_NAME[e.from]} → ${ENGINE_NAME[e.to]}: ${e.reason}`;
    case 'error':
      return e.message;
    case 'done':
      return e.summary;
    case 'usage':
      return [e.input !== undefined && `${e.input} in`, e.output !== undefined && `${e.output} out`, e.cacheRead && `${e.cacheRead} cached`, e.costUsd !== undefined && `≈ $${e.costUsd.toFixed(2)} API equivalent`].filter(Boolean).join(' · ');
  }
}

/** Shared presentation groups and states for the crew views. */
export const CREW_GROUPS = [
  { name: 'Code', ids: ['lead', 'dev', 'design', 'sec'] },
  { name: 'Life', ids: ['life', 'tutor', 'legal', 'acc'] },
] as const;

export function crewState(a: AgentView, needsUser = false): string {
  if (a.wait?.code === 'engine_exhausted' || a.lastEvent?.event.type === 'limit_reached') return 'Limit';
  if (needsUser || a.lastEvent?.event.type === 'needs_approval' || a.lastEvent?.event.type === 'waiting_for_user') return 'Waiting for me';
  if (a.state === 'working') return 'Working';
  return a.wait ? 'Queued' : 'Idle';
}
