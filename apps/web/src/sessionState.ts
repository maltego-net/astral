// Логика экрана сессии без React: состояние ответа из последнего запуска (KTD13), лента хода, применение живых дельт.
import type { AgentEvent, Approval } from '@kityz/core';
import { agentState, hhmm, type Tone } from './agentState.ts';
import type { Delta, Job, Session, SessionMessage } from './api.ts';
import { addEvents, type FeedItem } from './feed.ts';

export interface SessionView {
  session: Session;
  messages: SessionMessage[];
  job: { job: Job; events: FeedItem[] } | null;
  approvals: Approval[];
}

export type Phase = 'idle' | 'queued' | 'running' | 'waiting' | 'paused' | 'interrupted' | 'limit';
export interface Reply {
  phase: Phase;
  text: string | null;
  tone: Tone;
}
export type FeedEntry = { kind: 'event'; at: string; item: FeedItem } | { kind: 'approval'; at: string; approval: Approval };

const FINISHED = new Set(['done', 'failed', 'cancelled', 'limit']);
const WAIT_TEXT: Record<string, string> = {
  folder_busy: 'Folder busy: another session is working here. This one starts by itself when it is free.',
  engine_busy: 'Engine busy: waiting for a free slot.',
};
/** В ленте сессии только ход работы: начало и расход не интересны, итог и так записан ответом. */
const QUIET = new Set<AgentEvent['type']>(['started', 'usage', 'done']);
/** Запрос к владельцу: пока открыт, вместо строки стоит карточка с кнопками. */
const ASKS = new Set<AgentEvent['type']>(['needs_approval', 'waiting_for_user']);

/** Запуск идёт: то же правило, что на сервере (`active` в sessions.ts). */
export const jobActive = (job: Job | null | undefined) => !!job && !FINISHED.has(job.status);

/** Один ответ за раз (R24): во время запуска отправка выключена. */
export const canSend = (job: Job | null | undefined, text: string) => !jobActive(job) && text.trim().length > 0;

/** Убирает эмодзи и стрелку из текста событий: на экране сессии значков нет. */
export const plainText = (text: string) => text.replace(/\s*→\s*/g, ' to ').replace(/[\p{Extended_Pictographic}️‍]/gu, '').trim();

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function replyOf(job: Job | null, approvals: readonly Approval[], events: readonly FeedItem[] = []): Reply {
  const paused: Reply = { phase: 'paused', text: 'Waiting for you. The run is paused; your answer resumes it.', tone: 'wait' };
  switch (job?.status) {
    case undefined:
    case 'done':
      return { phase: 'idle', text: null, tone: 'idle' };
    case 'cancelled':
      return { phase: 'idle', text: 'Stopped', tone: 'idle' };
    case 'queued':
      return { phase: 'queued', text: (job.wait && (WAIT_TEXT[job.wait.code] ?? job.wait.text)) || 'Queued', tone: 'busy' };
    case 'waiting_approval':
      return paused;
    case 'failed':
      return { phase: 'interrupted', text: job.error ? `Interrupted: ${job.error.slice(0, 300)}` : 'Interrupted', tone: 'bad' };
    case 'limit':
      return { phase: 'limit', text: `Usage limit reached${job.resetAt ? `, resets at ${hhmm(job.resetAt)}` : ''}`, tone: 'sleep' };
  }
  if (approvals.some((a) => a.parkedAt)) return paused;
  if (approvals.length) return { phase: 'waiting', text: 'Needs your approval', tone: 'wait' };
  return { phase: 'running', text: plainText(sentence(agentState(events.findLast((e) => !ASKS.has(e.event.type))?.event).text)), tone: 'busy' };
}

/** Лента запуска: строки хода и карточки одобрений по времени; последнее message не повторяет записанный ответ. */
export function feedEntries({ job, approvals, messages }: SessionView): FeedEntry[] {
  if (!job) return [];
  const reply = messages.find((m) => m.role === 'assistant' && m.jobId === job.job.id)?.text.trim();
  const last = job.events.findLast((e) => e.event.type === 'message');
  const repeats = (e: FeedItem) => e === last && e.event.type === 'message' && e.event.text.trim() === reply;
  const rows = job.events.filter((e) => !QUIET.has(e.event.type) && !(approvals.length && ASKS.has(e.event.type)) && !repeats(e));
  const entries: FeedEntry[] = [...rows.map((item) => ({ kind: 'event' as const, at: item.at, item })), ...approvals.map((approval) => ({ kind: 'approval' as const, at: approval.createdAt, approval }))];
  return entries.sort((a, b) => a.at.localeCompare(b.at));
}

/** Честная подпись у переключателя режима: Codex не умеет спрашивать, а `.git` для него только на чтение. */
export function modeNote(engine: string, mode: Session['mode'], repoPath: string): string | null {
  if (engine !== 'codex' || !repoPath) return null;
  return mode === 'plan' ? 'Codex does not ask. In plan mode it only reads the folder.' : 'Codex does not ask: it works in a sandbox with secrets hidden. Its changes stay uncommitted.';
}

/**
 * Дельты, пришедшие, пока грузится снимок: start() вызывают при старте запроса, вернувшуюся функцию применяют к снимку.
 * Вне загрузки дельты не копятся. applyDelta идемпотентна, поэтому повтор уже учтённой дельты безвреден.
 */
export function replayLog() {
  let buf: Delta[] | null = null;
  return {
    push: (d: Delta) => void buf?.push(d),
    start() {
      const mine: Delta[] = (buf = []);
      return (snapshot: SessionView) => {
        if (buf === mine) buf = null;
        return mine.reduce(applyDelta, snapshot);
      };
    },
  };
}

/** Живая дельта → новый снимок экрана; чужие дельты возвращают тот же объект. */
export function applyDelta(v: SessionView, d: Delta): SessionView {
  switch (d.type) {
    case 'session.updated':
      return d.data.id === v.session.id ? { ...v, session: d.data } : v;
    case 'session.message':
      return d.data.sessionId !== v.session.id || v.messages.some((m) => m.id === d.data.id) ? v : { ...v, messages: [...v.messages, d.data] };
    case 'job.updated':
      if (d.data.taskId !== v.session.taskId) return v;
      // экран показывает последний запуск: новый начинает ленту заново
      return v.job?.job.id === d.data.id ? { ...v, job: { ...v.job, job: d.data } } : { ...v, job: { job: d.data, events: [] }, approvals: [] };
    case 'job.event':
      return v.job?.job.id === d.data.jobId ? { ...v, job: { ...v.job, events: [...addEvents(v.job.events, [d.data])] } } : v;
    case 'approval.updated': {
      if (v.job?.job.id !== d.data.jobId) return v;
      const rest = v.approvals.filter((a) => a.id !== d.data.id);
      return { ...v, approvals: d.data.status === 'pending' ? [...rest, d.data] : rest };
    }
    default:
      return v;
  }
}
