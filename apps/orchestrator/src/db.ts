// Весь доступ к SQLite — только здесь. Драйвер: встроенный node:sqlite (Node 24),
// без нативной сборки. Если придётся менять драйвер, меняется только этот файл.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentEvent,
  EngineId,
  NewTask,
  Task,
  TaskPatch,
  TaskStatus,
  Assignee,
  RunnerHello,
  RunnerJobFinished,
  Reminder,
  NewReminder,
  ReminderPatch,
  ReminderStatus,
  Approval,
  ApprovalStatus,
  Finding,
  TaskKind,
  MemoryItem,
} from '@kityz/core';
import type { z } from 'zod';
import type { Occurrence } from './ics.ts';

type Hello = z.infer<typeof RunnerHello>;
type JobFinished = z.infer<typeof RunnerJobFinished>;
type Row = Record<string, unknown>;

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

export const now = () => new Date().toISOString();
/** seq событий, которые пишет сам оркестратор (раннер считает с 0). */
const OWN_SEQ = 1_000_000_000;

export interface Machine {
  id: string;
  name: string;
  platform: string;
  roots: string[];
  engines: EngineId[];
  online: boolean;
  lastSeenAt: string | null;
}

export type Lane = 'main' | 'fast' | 'session';
/** Почему запуск ещё в очереди. */
export type WaitCode = 'machine_offline' | 'engine_busy' | 'engine_exhausted' | 'paused' | 'daily_cap' | 'folder_busy';

export interface EngineState {
  engine: EngineId;
  state: 'ok' | 'low' | 'exhausted';
  resetAt: string | null;
  reason: string | null;
  source: 'detector' | 'manual';
  updatedAt: string | null;
}

export interface Job {
  id: string;
  taskId: string;
  /** null — запуск ещё в очереди, движок выберет планировщик. */
  engine: EngineId | null;
  machineId: string | null;
  /** queued | running | done | failed | cancelled | limit | waiting_approval */
  status: string;
  lane: Lane;
  /** Движок, выбранный вручную для этого запуска. */
  wantEngine: EngineId | null;
  wait: { code: WaitCode; text: string } | null;
  /** Комментарий владельца к запуску («Вернуть» с доски). */
  note: string | null;
  sessionId: string | null;
  summary: string | null;
  error: string | null;
  /** run — обычный запуск, continuation — продолжение после лимита, answer — после ответа на запаркованный вопрос. */
  kind: JobKind;
  prevJobId: string | null;
  checkpoint: { ok: boolean; sha?: string; error?: string } | null;
  resetAt: string | null;
  /** Бинарные файлы, добавленные веткой при импорте (карточка push). */
  binaries: { path: string; size: number }[] | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface Message {
  id: string;
  thread: string;
  /** 'me', id агента или 'system'. */
  author: string;
  text: string;
  taskId: string | null;
  /** Агент-получатель личного сообщения агент → агент (тред team). */
  recipient: string | null;
  createdAt: string;
}

export interface StoredEvent {
  seq: number;
  at: string;
  event: AgentEvent;
}

const toMessage = (r: Row): Message => ({
  id: r.id as string,
  thread: r.thread as string,
  author: r.author as string,
  text: r.text as string,
  taskId: (r.task_id as string | null) ?? null,
  recipient: (r.recipient as string | null) ?? null,
  createdAt: r.created_at as string,
});

const toCelebration = (r: Row): Celebration => ({
  id: r.id as string,
  agentId: r.agent_id as string,
  taskId: r.task_id as string,
  kind: r.kind as Celebration['kind'],
  reasons: JSON.parse(r.reasons as string) as string[],
  createdAt: r.created_at as string,
  shownAt: (r.shown_at as string | null) ?? null,
});

const toTask = (r: Row): Task => ({
  id: r.id as string,
  title: r.title as string,
  details: r.details as string,
  assignee: r.assignee as Assignee,
  kind: ((r.kind as string | null) ?? 'task') as TaskKind,
  status: r.status as TaskStatus,
  priority: r.priority as Task['priority'],
  engine: (r.engine as EngineId | null) ?? null,
  parentId: (r.parent_id as string | null) ?? null,
  target: r.target_machine ? { machineId: r.target_machine as string, repoPath: r.target_repo as string } : null,
  strong: r.strong === 1,
  strongReasons: r.strong_reasons ? (JSON.parse(r.strong_reasons as string) as string[]) : null,
  dueAt: (r.due_at as string | null) ?? null,
  startAt: (r.start_at as string | null) ?? null,
  branch: (r.branch as string | null) ?? null,
  currentEngine: (r.current_engine as EngineId | null) ?? null,
  engineSwitches: (r.engine_switches as number | null) ?? 0,
  continueFromJob: (r.continue_from_job as string | null) ?? null,
  blockedReason: (r.blocked_reason as string | null) ?? null,
  createdBy: (r.created_by as string | null) ?? null,
  createdInJob: (r.created_in_job as string | null) ?? null,
  autoRun: r.auto_run === 1,
  dependsOn: r.deps ? (r.deps as string).split(',') : [],
  createdAt: r.created_at as string,
  updatedAt: r.updated_at as string,
});

export interface Handoff {
  version: number;
  jobId: string;
  agent: string;
  engine: string | null;
  content: string;
  createdAt: string;
}

export interface ToolCall {
  id: number;
  jobId: string;
  agent: string;
  tool: string;
  input: string;
  result: 'allowed' | 'denied';
  reason: string | null;
  at: string;
}

/** Запрос владельца/агента → выражение FTS5: каждое слово как префикс, все слова обязательны. */
export function ftsQuery(q: string): string | null {
  const words = q.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return words.length ? words.map((w) => `"${w}"*`).join(' ') : null;
}

export interface SessionGroup { id: string; name: string; position: number; createdAt: string }
export interface Session {
  id: string;
  taskId: string;
  title: string;
  groupId: string | null;
  engine: string; // claude | codex
  model: string;
  effort: string;
  mode: 'ask' | 'edit' | 'plan';
  machineId: string | null;
  repoPath: string; // пусто — сессия без папки
  createdAt: string;
  updatedAt: string;
}
export type NewSession = Pick<Session, 'title' | 'engine' | 'model' | 'effort'> & Partial<Pick<Session, 'groupId' | 'mode' | 'machineId' | 'repoPath'>>;
const SESSION_COLS = { title: 'title', groupId: 'group_id', engine: 'engine', model: 'model', effort: 'effort', mode: 'mode', machineId: 'machine_id', repoPath: 'repo_path' };
export type SessionPatch = Partial<Pick<Session, keyof typeof SESSION_COLS>>;
export interface SessionMessage { id: string; sessionId: string; role: 'user' | 'assistant'; text: string; jobId: string | null; createdAt: string }
const toSession = (r: Row): Session => ({
  id: r.id as string, taskId: r.task_id as string, title: r.title as string, groupId: (r.group_id as string | null) ?? null,
  engine: r.engine as string, model: r.model as string, effort: r.effort as string, mode: r.mode as Session['mode'],
  machineId: (r.machine_id as string | null) ?? null, repoPath: r.repo_path as string, createdAt: r.created_at as string, updatedAt: r.updated_at as string,
});

/** plan / coordinate / final — запуски Lead по эпику (планирование, разбор событий, итог). */
export type JobKind = 'run' | 'continuation' | 'answer' | 'plan' | 'coordinate' | 'final' | 'brief' | 'memory';

export type AttachmentStatus = 'draft' | 'ready' | 'delivered' | 'rejected' | 'expired';
/** Вложение (шаг 4.6): блоб — data/attachments/<sha256>; task_id null, пока черновик. */
export interface Attachment {
  id: string;
  sha256: string;
  gitBlob: string;
  size: number;
  mime: string;
  name: string;
  origName: string;
  agentId: string;
  taskId: string | null;
  status: AttachmentStatus;
  metaStripped: boolean;
  commitAllowed: boolean;
  createdAt: string;
  deliveredAt: string | null;
}
const toAttachment = (r: Row): Attachment => ({
  id: r.id as string,
  sha256: r.sha256 as string,
  gitBlob: r.git_blob as string,
  size: r.size as number,
  mime: r.mime as string,
  name: r.name as string,
  origName: r.orig_name as string,
  agentId: r.agent_id as string,
  taskId: (r.task_id as string | null) ?? null,
  status: r.status as AttachmentStatus,
  metaStripped: r.meta_stripped === 1,
  commitAllowed: r.commit_allowed === 1,
  createdAt: r.created_at as string,
  deliveredAt: (r.delivered_at as string | null) ?? null,
});

/** Праздник кота (шаг 4.5): prey — добыча, role — ролевая анимация, zoomies — ночная пасхалка. */
export interface Celebration {
  id: string;
  agentId: string;
  taskId: string;
  kind: 'prey' | 'role' | 'zoomies';
  reasons: string[];
  createdAt: string;
  shownAt: string | null;
}

export type BriefKind = 'morning' | 'weekly';
export interface BriefRow {
  date: string;
  kind: BriefKind;
  data: unknown;
  intro: string;
  introSource: 'model' | 'template';
  textMd: string;
  createdAt: string;
  pushedAt: string | null;
  journalStatus: string | null;
}
/** Документ на разбор Legal (5.6). */
export interface LegalDocument {
  id: string;
  taskId: string | null;
  attachmentId: string | null;
  sha256: string;
  name: string;
  kind: 'text' | 'scan';
  pages: number;
  /** Страницы после маскировки (только text). */
  text: string[] | null;
  masked: number;
  originalPath: string | null;
  notePath: string | null;
  createdAt: string;
  reviewedAt: string | null;
}
const toLegalDoc = (r: Row): LegalDocument => ({
  id: r.id as string,
  taskId: (r.task_id as string | null) ?? null,
  attachmentId: (r.attachment_id as string | null) ?? null,
  sha256: r.sha256 as string,
  name: r.name as string,
  kind: r.kind as LegalDocument['kind'],
  pages: r.pages as number,
  text: r.text_json ? (JSON.parse(r.text_json as string) as string[]) : null,
  masked: r.masked as number,
  originalPath: (r.original_path as string | null) ?? null,
  notePath: (r.note_path as string | null) ?? null,
  createdAt: r.created_at as string,
  reviewedAt: (r.reviewed_at as string | null) ?? null,
});
/** Срок, предложенный Legal (5.6): дату считает код, задачей становится после моего Accept. */
export interface DeadlineProposal {
  id: string;
  documentId: string;
  notePath: string | null;
  agentId: string;
  jobId: string | null;
  title: string;
  kind: string;
  anchor: { date: string; what: string };
  rule: import('@kityz/core').DeadlineRule;
  roll: import('@kityz/core').DeadlineRoll;
  daveDate: string | null;
  calcDate: string;
  safeDate: string;
  explanation: string[];
  quote: string;
  page: number | null;
  confidence: 'low' | 'medium' | 'high';
  note: string | null;
  flags: string[];
  status: 'pending' | 'accepted' | 'rejected';
  decidedDate: string | null;
  comment: string | null;
  todoId: string | null;
  eventId: string | null;
  createdAt: string;
  decidedAt: string | null;
}
const toProposalRow = (r: Row): DeadlineProposal => ({
  id: r.id as string,
  documentId: r.document_id as string,
  notePath: (r.note_path as string | null) ?? null,
  agentId: r.agent_id as string,
  jobId: (r.job_id as string | null) ?? null,
  title: r.title as string,
  kind: r.kind as string,
  anchor: JSON.parse(r.anchor_json as string) as DeadlineProposal['anchor'],
  rule: JSON.parse(r.rule_json as string) as DeadlineProposal['rule'],
  roll: r.roll as DeadlineProposal['roll'],
  daveDate: (r.dave_date as string | null) ?? null,
  calcDate: r.calc_date as string,
  safeDate: r.safe_date as string,
  explanation: JSON.parse(r.explanation_json as string) as string[],
  quote: r.quote as string,
  page: (r.page as number | null) ?? null,
  confidence: r.confidence as DeadlineProposal['confidence'],
  note: (r.note as string | null) ?? null,
  flags: (r.flags as string) ? (r.flags as string).split(',') : [],
  status: r.status as DeadlineProposal['status'],
  decidedDate: (r.decided_date as string | null) ?? null,
  comment: (r.comment as string | null) ?? null,
  todoId: (r.todo_id as string | null) ?? null,
  eventId: (r.event_id as string | null) ?? null,
  createdAt: r.created_at as string,
  decidedAt: (r.decided_at as string | null) ?? null,
});
/** Категория трат (5.7): лимиты в центах, null — без лимита. */
export interface MoneyCategory {
  id: string;
  label: string;
  space: string;
  weeklyLimitCents: number | null;
  monthlyCapCents: number | null;
  keywords: string[];
  sort: number;
}
const toCategory = (r: Row): MoneyCategory => ({
  id: r.id as string,
  label: r.label as string,
  space: r.space as string,
  weeklyLimitCents: (r.weekly_limit_cents as number | null) ?? null,
  monthlyCapCents: (r.monthly_cap_cents as number | null) ?? null,
  keywords: JSON.parse(r.keywords_json as string) as string[],
  sort: r.sort as number,
});
/** Запись учёта (5.7): amountCents > 0 — трата, < 0 — возврат или доход (direction in). */
export interface MoneyEntry {
  id: string;
  date: string;
  amountCents: number;
  currency: string;
  amountEurCents: number;
  fx: boolean;
  direction: 'out' | 'in';
  merchant: string;
  category: string;
  tag: string | null;
  space: string;
  payment: string;
  /** n26 | wise | mono | tr | cash; null when unknown (quick entry, receipt). */
  account: string | null;
  source: 'receipt' | 'invoice' | 'csv' | 'manual' | 'bob';
  documentId: string | null;
  csvRowHash: string | null;
  importId: string | null;
  note: string | null;
  flags: string[];
  /** linked — строка выписки, совпавшая с чеком: в учёт не идёт. */
  status: 'draft' | 'accepted' | 'rejected' | 'linked';
  createdBy: string;
  createdAt: string;
  decidedAt: string | null;
  linkedEntryId: string | null;
}
export type NewMoneyEntry = Omit<MoneyEntry, 'id' | 'createdAt' | 'decidedAt' | 'currency' | 'fx' | 'payment' | 'account' | 'documentId' | 'csvRowHash' | 'importId' | 'note' | 'flags' | 'linkedEntryId'> &
  Partial<Pick<MoneyEntry, 'currency' | 'fx' | 'payment' | 'account' | 'documentId' | 'csvRowHash' | 'importId' | 'note' | 'flags' | 'linkedEntryId'>>;
const MONEY_COLS: Record<string, string> = {
  date: 'date', amountCents: 'amount_cents', currency: 'currency', amountEurCents: 'amount_eur_cents', fx: 'fx', direction: 'direction', merchant: 'merchant', category: 'category', tag: 'tag', space: 'space',
  payment: 'payment', account: 'account', source: 'source', documentId: 'document_id', csvRowHash: 'csv_row_hash', importId: 'import_id', note: 'note', flags: 'flags', status: 'status', createdBy: 'created_by', decidedAt: 'decided_at', linkedEntryId: 'linked_entry_id',
};
const moneyValue = (k: string, v: unknown): SQLInputValue => (k === 'flags' ? (v as string[]).join(',') : typeof v === 'boolean' ? (v ? 1 : 0) : ((v ?? null) as SQLInputValue));
const toEntry = (r: Row): MoneyEntry => ({
  id: r.id as string,
  date: r.date as string,
  amountCents: r.amount_cents as number,
  currency: r.currency as string,
  amountEurCents: r.amount_eur_cents as number,
  fx: r.fx === 1,
  direction: r.direction as MoneyEntry['direction'],
  merchant: r.merchant as string,
  category: r.category as string,
  tag: (r.tag as string | null) ?? null,
  space: r.space as string,
  payment: r.payment as string,
  account: (r.account as string | null) ?? null,
  source: r.source as MoneyEntry['source'],
  documentId: (r.document_id as string | null) ?? null,
  csvRowHash: (r.csv_row_hash as string | null) ?? null,
  importId: (r.import_id as string | null) ?? null,
  note: (r.note as string | null) ?? null,
  flags: (r.flags as string) ? (r.flags as string).split(',') : [],
  status: r.status as MoneyEntry['status'],
  createdBy: r.created_by as string,
  createdAt: r.created_at as string,
  decidedAt: (r.decided_at as string | null) ?? null,
  linkedEntryId: (r.linked_entry_id as string | null) ?? null,
});
const toReport = (r: Row): FindingsReport => ({
  id: r.id as string,
  taskId: r.task_id as string,
  jobId: r.job_id as string,
  agent: r.agent as string,
  summary: r.summary as string,
  findings: JSON.parse(r.findings as string) as FindingsReport['findings'],
  createdAt: r.created_at as string,
});
const toBrief = (r: Row): BriefRow => ({
  date: r.date as string,
  kind: r.kind as BriefKind,
  data: JSON.parse(r.data_json as string) as unknown,
  intro: r.intro as string,
  introSource: r.intro_source as 'model' | 'template',
  textMd: r.text_md as string,
  createdAt: r.created_at as string,
  pushedAt: (r.pushed_at as string | null) ?? null,
  journalStatus: (r.journal_status as string | null) ?? null,
});
export interface FindingsReport {
  id: string;
  taskId: string;
  jobId: string;
  agent: string;
  summary: string;
  /** Находки; у high / critical — задача, созданная из находки. */
  findings: (Finding & { taskId?: string })[];
  createdAt: string;
}

const toJob = (r: Row): Job => ({
  id: r.id as string,
  taskId: r.task_id as string,
  engine: ((r.engine as string) || null) as EngineId | null,
  machineId: (r.machine_id as string) || null,
  status: r.status as string,
  lane: ((r.lane as string | null) ?? 'main') as Lane,
  wantEngine: (r.want_engine as EngineId | null) ?? null,
  wait: r.wait_code ? { code: r.wait_code as WaitCode, text: (r.wait_text as string | null) ?? '' } : null,
  note: (r.note as string | null) ?? null,
  sessionId: (r.session_id as string | null) ?? null,
  summary: (r.summary as string | null) ?? null,
  error: (r.error as string | null) ?? null,
  kind: ((r.kind as string | null) ?? 'run') as Job['kind'],
  prevJobId: (r.prev_job_id as string | null) ?? null,
  checkpoint: r.checkpoint ? (JSON.parse(r.checkpoint as string) as Job['checkpoint']) : null,
  resetAt: (r.reset_at as string | null) ?? null,
  binaries: r.binaries ? (JSON.parse(r.binaries as string) as Job['binaries']) : null,
  createdAt: r.created_at as string,
  startedAt: (r.started_at as string | null) ?? null,
  finishedAt: (r.finished_at as string | null) ?? null,
});

const toReminder = (r: Row): Reminder => ({
  id: r.id as string,
  text: r.text as string,
  dueAt: r.due_at as string,
  repeat: (r.repeat as string | null) ?? null,
  status: r.status as ReminderStatus,
  createdAt: r.created_at as string,
  taskId: (r.task_id as string | null) ?? null,
  offsetMin: (r.offset_min as number | null) ?? null,
  urgent: r.urgent === 1,
  eventId: (r.event_id as string | null) ?? null,
});

/** Строка моего todo (5.2) — без полей запусков агента. */
export interface TodoRow {
  id: string;
  title: string;
  details: string;
  status: string;
  priority: Task['priority'];
  dueDate: string | null;
  dueTime: string | null;
  dueAt: string | null;
  repeat: string | null;
  repeatFrom: 'schedule' | 'completion';
  list: string;
  createdBy: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
const toTodoRow = (r: Row): TodoRow => ({
  id: r.id as string,
  title: r.title as string,
  details: r.details as string,
  status: r.status as string,
  priority: r.priority as Task['priority'],
  dueDate: (r.due_date as string | null) ?? null,
  dueTime: (r.due_time as string | null) ?? null,
  dueAt: (r.due_at as string | null) ?? null,
  repeat: (r.repeat as string | null) ?? null,
  repeatFrom: ((r.repeat_from as string | null) ?? 'schedule') as TodoRow['repeatFrom'],
  list: (r.list as string | null) ?? 'inbox',
  createdBy: (r.created_by as string | null) ?? null,
  completedAt: (r.completed_at as string | null) ?? null,
  createdAt: r.created_at as string,
  updatedAt: r.updated_at as string,
});
/** Подписка календаря (5.3) как в БД: url_enc наружу не уходит (см. calendar.ts). */
export interface CalSourceRow {
  id: string;
  name: string;
  kind: 'uni' | 'personal' | 'other';
  urlEnc: string;
  urlHint: string;
  agentVisibility: 'full' | 'busy' | 'hidden';
  defaultReminderMin: number | null;
  enabled: boolean;
  etag: string | null;
  lastModified: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  errorCount: number;
  warning: string | null;
  nextFetchAt: string | null;
  createdAt: string;
}
const toCalSource = (r: Row): CalSourceRow => ({
  id: r.id as string,
  name: r.name as string,
  kind: r.kind as CalSourceRow['kind'],
  urlEnc: r.url_enc as string,
  urlHint: r.url_hint as string,
  agentVisibility: r.agent_visibility as CalSourceRow['agentVisibility'],
  defaultReminderMin: (r.default_reminder_min as number | null) ?? null,
  enabled: r.enabled === 1,
  etag: (r.etag as string | null) ?? null,
  lastModified: (r.last_modified as string | null) ?? null,
  lastOkAt: (r.last_ok_at as string | null) ?? null,
  lastError: (r.last_error as string | null) ?? null,
  errorCount: (r.error_count as number | null) ?? 0,
  warning: (r.warning as string | null) ?? null,
  nextFetchAt: (r.next_fetch_at as string | null) ?? null,
  createdAt: r.created_at as string,
});
const CAL_SOURCE_COLS = {
  name: 'name', kind: 'kind', urlEnc: 'url_enc', urlHint: 'url_hint', agentVisibility: 'agent_visibility', defaultReminderMin: 'default_reminder_min',
  enabled: 'enabled', etag: 'etag', lastModified: 'last_modified', lastOkAt: 'last_ok_at', lastError: 'last_error', errorCount: 'error_count', warning: 'warning', nextFetchAt: 'next_fetch_at',
} as const;
export type CalSourceFields = Partial<Pick<CalSourceRow, keyof typeof CAL_SOURCE_COLS>>;

export interface CalOccRow extends Occurrence {
  sourceId: string;
}
const toOcc = (r: Row): CalOccRow => ({
  sourceId: r.source_id as string,
  uid: r.uid as string,
  recurrenceId: (r.recurrence_id as string | null) ?? null,
  startAt: r.start_at as string,
  endAt: r.end_at as string,
  allDay: r.all_day === 1,
  startDate: r.start_date as string,
  endDate: r.end_date as string,
  title: r.title as string,
  location: (r.location as string | null) ?? null,
  description: (r.description as string | null) ?? null,
  status: (r.status as string | null) ?? null,
  transp: (r.transp as string | null) ?? null,
});

/** Моё событие (5.3): местные дата и время в USER_TZ, конец включительно. */
export interface CalEventRow {
  id: string;
  title: string;
  startDate: string;
  startTime: string | null;
  endDate: string;
  endTime: string | null;
  repeat: string | null;
  exdates: string[];
  location: string;
  notes: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
const toCalEvent = (r: Row): CalEventRow => ({
  id: r.id as string,
  title: r.title as string,
  startDate: r.start_date as string,
  startTime: (r.start_time as string | null) ?? null,
  endDate: r.end_date as string,
  endTime: (r.end_time as string | null) ?? null,
  repeat: (r.repeat as string | null) ?? null,
  exdates: JSON.parse((r.exdates as string | null) ?? '[]') as string[],
  location: (r.location as string | null) ?? '',
  notes: (r.notes as string | null) ?? '',
  createdBy: r.created_by as string,
  createdAt: r.created_at as string,
  updatedAt: r.updated_at as string,
});
const CAL_EVENT_COLS = { title: 'title', startDate: 'start_date', startTime: 'start_time', endDate: 'end_date', endTime: 'end_time', repeat: 'repeat', exdates: 'exdates', location: 'location', notes: 'notes' } as const;
export type CalEventFields = Partial<Pick<CalEventRow, keyof typeof CAL_EVENT_COLS>>;

/** Предложение правки vault агентом (5.1). */
export interface VaultProposal {
  id: string;
  agentId: string;
  jobId: string | null;
  path: string;
  baseHash: string | null;
  content: string;
  reason: string;
  status: 'pending' | 'applied' | 'rejected' | 'stale';
  approvalId: string | null;
  comment: string | null;
  createdAt: string;
  decidedAt: string | null;
}
export interface VaultCounters {
  reads: number;
  readBytes: number;
  writes: number;
  imageBytes: number;
}
/** Счётчики vault за запуск; нет строки — нули. */
const counters = (r: Row | undefined): VaultCounters =>
  r ? { reads: r.reads as number, readBytes: r.read_bytes as number, writes: r.writes as number, imageBytes: r.image_bytes as number } : { reads: 0, readBytes: 0, writes: 0, imageBytes: 0 };
const toProposal = (r: Row): VaultProposal => ({
  id: r.id as string,
  agentId: r.agent_id as string,
  jobId: (r.job_id as string | null) ?? null,
  path: r.path as string,
  baseHash: (r.base_hash as string | null) ?? null,
  content: r.content as string,
  reason: r.reason as string,
  status: r.status as VaultProposal['status'],
  approvalId: (r.approval_id as string | null) ?? null,
  comment: (r.comment as string | null) ?? null,
  createdAt: r.created_at as string,
  decidedAt: (r.decided_at as string | null) ?? null,
});
export interface VaultLinkRow {
  from: string;
  toName: string;
  heading: string | null;
  block: string | null;
  embed: boolean;
  line: number;
  context: string;
}
const toLink = (r: Row): VaultLinkRow => ({
  from: r.from as string,
  toName: r.to_name as string,
  heading: (r.heading as string | null) ?? null,
  block: (r.block as string | null) ?? null,
  embed: r.embed === 1,
  line: r.line as number,
  context: (r.context as string | null) ?? '',
});
export interface VaultAuditRow {
  id: number;
  at: string;
  who: string;
  op: string;
  path: string;
  zone: string | null;
  hashBefore: string | null;
  hashAfter: string | null;
  jobId: string | null;
}

export interface Completion { id: number; taskId: string; occurrenceDate: string | null; completedAt: string; prev: string }
const TODO_COLS = { title: 'title', details: 'details', status: 'status', priority: 'priority', dueDate: 'due_date', dueTime: 'due_time', dueAt: 'due_at', repeat: 'repeat', repeatFrom: 'repeat_from', list: 'list', completedAt: 'completed_at' } as const;
export type TodoFields = Partial<Pick<TodoRow, keyof typeof TODO_COLS>>;

const toApproval = (r: Row): Approval => ({
  id: r.id as string,
  jobId: r.job_id as string,
  agent: r.agent as string,
  kind: r.kind as Approval['kind'],
  text: r.text as string,
  details: (r.details as string | null) ?? null,
  options: r.options ? (JSON.parse(r.options as string) as string[]) : null,
  execute: (r.execute as Approval['execute']) ?? null,
  taskId: (r.task_id as string | null) ?? null,
  cls: (r.class as Approval['cls']) ?? null,
  category: (r.category as string | null) ?? null,
  reason: (r.reason as string | null) ?? null,
  scope: (r.scope as Approval['scope']) ?? null,
  status: r.status as ApprovalStatus,
  answer: (r.answer as string | null) ?? null,
  createdAt: r.created_at as string,
  expiresAt: r.expires_at as string,
  answeredAt: (r.answered_at as string | null) ?? null,
  parkedAt: (r.parked_at as string | null) ?? null,
  detailsHash: detailsHash(r.category as string | null, r.text as string, r.details as string | null),
  outcome: (r.outcome as string | null) ?? null,
});

/** Хеш того, что я вижу в карточке одобрения: подмена details между показом и кликом → 409. */
export const detailsHash = (category: string | null, summary: string, details: string | null) =>
  createHash('sha256').update(JSON.stringify({ category, summary, details })).digest('hex');

const toEngineState = (r: Row): EngineState => ({
  engine: r.engine as EngineId,
  state: r.state as EngineState['state'],
  resetAt: (r.reset_at as string | null) ?? null,
  reason: (r.reason as string | null) ?? null,
  source: r.source as EngineState['source'],
  updatedAt: r.updated_at as string,
});

const toMachine = (r: Row): Machine => ({
  id: r.id as string,
  name: r.name as string,
  platform: r.platform as string,
  roots: JSON.parse(r.roots as string),
  engines: JSON.parse(r.engines as string),
  online: r.online === 1,
  lastSeenAt: (r.last_seen_at as string | null) ?? null,
});

function migrate(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  for (const file of files) {
    const version = file.slice(0, -4);
    if (applied.has(version)) continue;
    const sql = fs.readFileSync(new URL(file, MIGRATIONS_DIR), 'utf8');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(version, now());
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${file} failed: ${(e as Error).message}`);
    }
  }
}

/** Открывает базу (`:memory:` для тестов), включает WAL и внешние ключи, применяет миграции. */
export interface LearnCardRow { id: string; deck: string; path: string; kind: string; front: string; back: string; state: string | null; due: string | null; introducedAt: string | null; bad: boolean }
const toLearnCard = (r: Record<string, unknown>): LearnCardRow => ({
  id: r.id as string, deck: r.deck as string, path: r.path as string, kind: r.kind as string, front: r.front as string, back: r.back as string,
  state: (r.state_json as string | null) ?? null, due: (r.due as string | null) ?? null, introducedAt: (r.introduced_at as string | null) ?? null, bad: r.bad === 1,
});

export function openDb(file: string) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  migrate(db);

  // зависимости задачи — одной строкой через запятую (id без запятых)
  const TASK = `SELECT t.*, (SELECT group_concat(depends_on) FROM task_deps WHERE task_id = t.id) AS deps FROM tasks t`;
  const getTask = db.prepare(`${TASK} WHERE t.id = ?`);

  /** Служебная задача с заданным id; создаётся один раз. */
  const ensureTask = (id: string, title: string, assignee: Assignee) => {
    const ts = now();
    db.prepare(
      `INSERT INTO tasks (id, title, details, assignee, status, priority, strong, created_at, updated_at)
       VALUES (?, ?, '', ?, 'in_progress', 'normal', 0, ?, ?) ON CONFLICT (id) DO NOTHING`,
    ).run(id, title, assignee, ts, ts);
  };

  return {
    close: () => db.close(),
    ping: () => db.prepare('SELECT 1 AS ok').get()?.ok === 1,

    tasks: {
      get(id: string): Task | null {
        const r = getTask.get(id);
        return r ? toTask(r) : null;
      },

      list(filter: { assignee?: Assignee | undefined; status?: TaskStatus | undefined; parentId?: string | undefined }): Task[] {
        const where: string[] = [];
        const args: SQLInputValue[] = [];
        if (filter.assignee) (where.push('t.assignee = ?'), args.push(filter.assignee));
        if (filter.status) (where.push('t.status = ?'), args.push(filter.status));
        if (filter.parentId) (where.push('t.parent_id = ?'), args.push(filter.parentId));
        where.push(`t.id NOT LIKE 'chat-%' AND t.id NOT LIKE 'brief-%'`); // служебные задачи чатов и брифа — не в списке задач
        const sql = `${TASK} WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC`;
        return db.prepare(sql).all(...args).map(toTask);
      },

      create(t: NewTask, by: { createdBy: string; createdInJob?: string | null; status?: 'backlog' | 'proposed'; dependsOn?: string[] } = { createdBy: 'me' }): Task {
        const ts = now();
        const id = randomUUID();
        db.prepare(
          `INSERT INTO tasks (id, title, details, assignee, kind, status, priority, engine, parent_id,
             target_machine, target_repo, strong, due_at, start_at, created_by, created_in_job, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          t.title,
          t.details ?? '',
          t.assignee,
          t.kind ?? 'task',
          by.status ?? 'backlog',
          t.priority ?? 'normal',
          t.engine ?? null,
          t.parentId ?? null,
          t.target?.machineId ?? null,
          t.target?.repoPath ?? null,
          t.dueAt ?? null,
          t.startAt ?? null,
          by.createdBy,
          by.createdInJob ?? null,
          ts,
          ts,
        );
        for (const dep of by.dependsOn ?? []) db.prepare('INSERT OR IGNORE INTO task_deps (task_id, depends_on) VALUES (?, ?)').run(id, dep);
        return this.get(id)!;
      },

      /** Подзадачи (без вложенных). */
      children(parentId: string): Task[] {
        return db.prepare(`${TASK} WHERE t.parent_id = ? ORDER BY t.created_at, t.rowid`).all(parentId).map(toTask);
      },

      /** Задачи, которые должны запуститься сами (одобренный план) и ещё не начаты. */
      autoRunnable(): Task[] {
        return db.prepare(`${TASK} WHERE t.auto_run = 1 AND t.status = 'backlog' ORDER BY t.created_at, t.rowid`).all().map(toTask);
      },

      /** Одобрение плана: proposed → backlog с auto_run (выбранные), снятые галочкой — cancelled. */
      approvePlan(ids: string[], excluded: string[]): void {
        const ts = now();
        for (const id of ids) db.prepare(`UPDATE tasks SET status = 'backlog', auto_run = 1, updated_at = ? WHERE id = ? AND status = 'proposed'`).run(ts, id);
        for (const id of excluded) db.prepare(`UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'proposed'`).run(ts, id);
      },

      /** Служебные поля запуска задачи (ветка, движок, продолжение); не меняют updated_at. */
      setRun(id: string, p: Partial<Pick<Task, 'branch' | 'currentEngine' | 'engineSwitches' | 'continueFromJob' | 'blockedReason'>>): Task | null {
        const cols = { branch: 'branch', currentEngine: 'current_engine', engineSwitches: 'engine_switches', continueFromJob: 'continue_from_job', blockedReason: 'blocked_reason' } as const;
        const keys = Object.keys(p) as (keyof typeof cols)[];
        if (keys.length) db.prepare(`UPDATE tasks SET ${keys.map((k) => `${cols[k]} = ?`).join(', ')} WHERE id = ?`).run(...(keys.map((k) => p[k] ?? null) as SQLInputValue[]), id);
        return this.get(id);
      },

      /** Итог оценки «сильной» задачи (шаг 4.5). */
      setStrong(id: string, strong: boolean, reasons: string[]): Task | null {
        db.prepare('UPDATE tasks SET strong = ?, strong_reasons = ? WHERE id = ?').run(strong ? 1 : 0, JSON.stringify(reasons), id);
        return this.get(id);
      },

      /** Сколько задач агент поставил начиная с `since` (лимит в сутки). */
      countCreatedBy(agent: string, since: string): number {
        return db.prepare('SELECT count(*) AS n FROM tasks WHERE created_by = ? AND created_at >= ?').get(agent, since)?.n as number;
      },

      /** Открытые задачи исполнителя — для проверки дублей. */
      open(assignee: string): Task[] {
        return db.prepare(`SELECT * FROM tasks WHERE assignee = ? AND status NOT IN ('done', 'cancelled')`).all(assignee).map(toTask);
      },

      /** Отложенный старт: задачи в Backlog, чьё время пришло. */
      dueToStart(at: string): Task[] {
        return db.prepare(`SELECT * FROM tasks WHERE start_at IS NOT NULL AND start_at <= ? AND status = 'backlog'`).all(at).map(toTask);
      },

      /** Служебная задача с заданным id (чат агента); создаётся один раз. */
      ensure(id: string, title: string, assignee: Assignee): Task {
        ensureTask(id, title, assignee);
        return this.get(id)!;
      },

      patch(id: string, p: TaskPatch): Task | null {
        const cols: Record<keyof TaskPatch, string> = {
          title: 'title',
          details: 'details',
          assignee: 'assignee',
          status: 'status',
          priority: 'priority',
          dueAt: 'due_at',
          startAt: 'start_at',
        };
        const keys = Object.keys(p) as (keyof TaskPatch)[];
        const set = keys.map((k) => `${cols[k]} = ?`).concat('updated_at = ?').join(', ');
        const args = keys.map((k) => p[k] ?? null) as SQLInputValue[];
        const r = db.prepare(`UPDATE tasks SET ${set} WHERE id = ?`).run(...args, now(), id);
        return r.changes ? this.get(id) : null;
      },

      /** Зависимости задачи (Lead через manage_task): ветка начнётся от ветки последней готовой. */
      setDeps(id: string, deps: string[]): void {
        db.prepare('DELETE FROM task_deps WHERE task_id = ?').run(id);
        for (const dep of deps) db.prepare('INSERT OR IGNORE INTO task_deps (task_id, depends_on) VALUES (?, ?)').run(id, dep);
      },

      /** Репозиторий задачи (Lead через manage_task): только пока у неё нет ветки. */
      setTarget(id: string, t: { machineId: string; repoPath: string }): void {
        db.prepare('UPDATE tasks SET target_machine = ?, target_repo = ?, updated_at = ? WHERE id = ?').run(t.machineId, t.repoPath, now(), id);
      },
    },

    jobs: {
      get(id: string): Job | null {
        const r = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
        return r ? toJob(r) : null;
      },

      /** Новый запуск в очереди: движок и машину выберет планировщик. */
      create(j: { taskId: string; lane?: Lane; kind?: JobKind; prevJobId?: string | null; wantEngine?: EngineId | null; note?: string | null }): string {
        const id = randomUUID();
        db.prepare(`INSERT INTO jobs (id, task_id, engine, machine_id, status, lane, kind, prev_job_id, want_engine, note, created_at) VALUES (?, ?, '', '', 'queued', ?, ?, ?, ?, ?, ?)`).run(
          id,
          j.taskId,
          j.lane ?? 'main',
          j.kind ?? 'run',
          j.prevJobId ?? null,
          j.wantEngine ?? null,
          j.note ?? null,
          now(),
        );
        return id;
      },

      /** Очередь по приоритету задачи (urgent → low), затем по времени постановки. */
      queued(): Job[] {
        return db
          .prepare(
            `SELECT j.* FROM jobs j JOIN tasks t ON t.id = j.task_id WHERE j.status = 'queued'
             ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, j.created_at, j.rowid`,
          )
          .all()
          .map(toJob);
      },
      running(): Job[] {
        return db.prepare(`SELECT * FROM jobs WHERE status = 'running'`).all().map(toJob);
      },
      /** queued → running с движком и машиной (это и есть резерв слота); false — запуск уже не в очереди. */
      start(id: string, engine: EngineId, machineId: string): boolean {
        return (
          db
            .prepare(`UPDATE jobs SET status = 'running', engine = ?, machine_id = ?, wait_code = NULL, wait_text = NULL, started_at = ? WHERE id = ? AND status = 'queued'`)
            .run(engine, machineId, now(), id).changes === 1
        );
      },
      /** Отправить раннеру не удалось — обратно в очередь, слот свободен. */
      requeue(id: string): void {
        db.prepare(`UPDATE jobs SET status = 'queued', engine = '', machine_id = '', started_at = NULL WHERE id = ? AND status = 'running'`).run(id);
      },
      /** Причина ожидания; true — изменилась. */
      setWait(id: string, code: WaitCode, text: string): boolean {
        // 6.5: смена причины — строка журнала (wait_code снимается при старте; без журнала «Why it stalled» не восстановить)
        db.prepare(`INSERT INTO activity_log (at, kind, subject, detail) SELECT ?, 'wait', id, ? FROM jobs WHERE id = ? AND wait_code IS NOT ?`).run(now(), code, id, code);
        return db.prepare(`UPDATE jobs SET wait_code = ?, wait_text = ? WHERE id = ? AND (wait_code IS NOT ? OR wait_text IS NOT ?)`).run(code, text, id, code, text).changes === 1;
      },
      /** Снять запуск из очереди без раннера. */
      cancelQueued(id: string): boolean {
        return db.prepare(`UPDATE jobs SET status = 'cancelled', error = 'cancelled while queued', finished_at = ? WHERE id = ? AND status = 'queued'`).run(now(), id).changes === 1;
      },
      setStatus(id: string, status: string): void {
        db.prepare('UPDATE jobs SET status = ? WHERE id = ?').run(status, id);
      },
      /** Сколько запусков агента в полосе main стартовало начиная с `since` (дневной лимит). */
      startedSince(agent: string, since: string): number {
        return db
          .prepare(`SELECT count(*) AS n FROM jobs j JOIN tasks t ON t.id = j.task_id WHERE t.assignee = ? AND j.lane = 'main' AND j.started_at >= ?`)
          .get(agent, since)?.n as number;
      },

      /** Факты раннера о worktree в момент остановки. */
      facts(id: string): string | null {
        return (db.prepare('SELECT facts FROM jobs WHERE id = ?').get(id)?.facts as string | null) ?? null;
      },
      /** Запуски задачи по порядку. */
      byTask(taskId: string): Job[] {
        return db.prepare('SELECT * FROM jobs WHERE task_id = ? ORDER BY rowid').all(taskId).map(toJob);
      },

      finish(m: JobFinished): void {
        db.prepare(
          `UPDATE jobs SET status = ?, summary = ?, error = ?, session_id = coalesce(?, session_id), finished_at = ?,
             facts = ?, checkpoint = ?, reset_at = ?, binaries = ? WHERE id = ?`,
        ).run(m.status, m.summary ?? null, m.error ?? null, m.sessionId ?? null, now(), m.facts ?? null, m.checkpoint ? JSON.stringify(m.checkpoint) : null, m.resetAt ?? null, m.binaries?.length ? JSON.stringify(m.binaries) : null, m.jobId);
        if (m.rawTail) {
          db.prepare(`INSERT INTO engine_raw (job_id, engine, exit_code, tail, created_at) SELECT id, engine, ?, ?, ? FROM jobs WHERE id = ?`).run(
            m.exitCode ?? null,
            m.rawTail,
            now(),
            m.jobId,
          );
        }
      },

      /** Раннер перезапустился: его `running`-запуски, которых нет среди активных, уже не завершатся. Возвращает их id. */
      failOrphans(machineId: string, activeJobs: readonly string[]): string[] {
        const keep = activeJobs.length ? `AND id NOT IN (${activeJobs.map(() => '?').join(', ')})` : '';
        return db
          .prepare(`UPDATE jobs SET status = 'failed', error = 'runner restarted', finished_at = ? WHERE machine_id = ? AND status = 'running' ${keep} RETURNING id`)
          .all(now(), machineId, ...activeJobs)
          .map((r) => r.id as string);
      },
    },

    events: {
      /** Пишет событие; `false`, если такой (jobId, seq) уже был. Первое событие переводит запуск в `running`. */
      add(jobId: string, seq: number, at: string, event: AgentEvent): boolean {
        const r = db
          .prepare('INSERT INTO events (job_id, seq, at, type, payload) VALUES (?, ?, ?, ?, ?) ON CONFLICT (job_id, seq) DO NOTHING')
          .run(jobId, seq, at, event.type, JSON.stringify(event));
        if (r.changes) {
          db.prepare(`UPDATE jobs SET status = 'running', started_at = coalesce(started_at, ?) WHERE id = ? AND status = 'queued'`).run(at, jobId);
        }
        return r.changes === 1;
      },

      /** Событие от самого оркестратора (needs_approval): свой диапазон seq, чтобы не столкнуться с кадрами раннера. */
      addOwn(jobId: string, event: AgentEvent): StoredEvent {
        const seq = ((db.prepare('SELECT max(seq) AS m FROM events WHERE job_id = ? AND seq >= ?').get(jobId, OWN_SEQ)?.m as number | null) ?? OWN_SEQ - 1) + 1;
        const at = now();
        db.prepare('INSERT INTO events (job_id, seq, at, type, payload) VALUES (?, ?, ?, ?, ?)').run(jobId, seq, at, event.type, JSON.stringify(event));
        return { seq, at, event };
      },

      list(jobId: string): StoredEvent[] {
        return db
          .prepare('SELECT seq, at, payload FROM events WHERE job_id = ? ORDER BY seq')
          .all(jobId)
          .map((r) => ({ seq: r.seq as number, at: r.at as string, event: JSON.parse(r.payload as string) as AgentEvent }))
          // свои события оркестратора (seq с OWN_SEQ) встают по времени между кадрами раннера
          .sort((a, b) => (a.seq < OWN_SEQ && b.seq < OWN_SEQ ? a.seq - b.seq : Date.parse(a.at) - Date.parse(b.at) || a.seq - b.seq));
      },

      count(jobId: string): number {
        return db.prepare('SELECT count(*) AS n FROM events WHERE job_id = ?').get(jobId)?.n as number;
      },
    },

    messages: {
      add(m: { thread: string; author: string; text: string; taskId?: string | null; recipient?: string | null }): Message {
        const msg = { id: randomUUID(), thread: m.thread, author: m.author, text: m.text, taskId: m.taskId ?? null, recipient: m.recipient ?? null, createdAt: now() };
        db.prepare('INSERT INTO messages (id, thread, author, text, task_id, recipient, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          msg.id,
          msg.thread,
          msg.author,
          msg.text,
          msg.taskId,
          msg.recipient,
          msg.createdAt,
        );
        return msg;
      },
      /** Последние `limit` сообщений треда, новые снизу. */
      /** Непрочитанное в треде: всё, что написал не я, позже отметки «прочитано». */
      unread(thread: string, since: string): number {
        return (db.prepare("SELECT count(*) AS n FROM messages WHERE thread = ? AND author != 'me' AND created_at > ?").get(thread, since)?.n as number) ?? 0;
      },
      list(thread: string, limit: number): Message[] {
        return db
          .prepare('SELECT * FROM (SELECT rowid AS r, * FROM messages WHERE thread = ? ORDER BY rowid DESC LIMIT ?) ORDER BY r')
          .all(thread, limit)
          .map(toMessage);
      },
      /** Сообщения, связанные с задачей (любые треды), новые снизу. */
      byTask(taskId: string, limit: number): Message[] {
        return db
          .prepare('SELECT * FROM (SELECT rowid AS r, * FROM messages WHERE task_id = ? ORDER BY rowid DESC LIMIT ?) ORDER BY r')
          .all(taskId, limit)
          .map(toMessage);
      },
      /** Непрочитанные входящие агента (старые первыми) — сразу помечаются прочитанными. */
      takeInbox(agent: string, limit: number): Message[] {
        const rows = db.prepare('SELECT * FROM messages WHERE recipient = ? AND read_at IS NULL ORDER BY rowid LIMIT ?').all(agent, limit).map(toMessage);
        const mark = db.prepare('UPDATE messages SET read_at = ? WHERE id = ?');
        const ts = now();
        for (const m of rows) mark.run(ts, m.id);
        return rows;
      },
    },

    agents: {
      /** Последний запуск по задачам агента и его последнее событие — для GET /agents. */
      latest(agentId: string): { job: Job; lastEvent: StoredEvent | null } | null {
        const r = db
          .prepare('SELECT j.* FROM jobs j JOIN tasks t ON t.id = j.task_id WHERE t.assignee = ? ORDER BY j.rowid DESC LIMIT 1')
          .get(agentId);
        if (!r) return null;
        const runner = db.prepare('SELECT seq, at, payload FROM events WHERE job_id = ? AND seq < ? ORDER BY seq DESC LIMIT 1').get(r.id as string, OWN_SEQ);
        const own = db.prepare('SELECT seq, at, payload FROM events WHERE job_id = ? AND seq >= ? ORDER BY seq DESC LIMIT 1').get(r.id as string, OWN_SEQ);
        const e = runner && own ? (Date.parse(own.at as string) > Date.parse(runner.at as string) ? own : runner) : (runner ?? own);
        return { job: toJob(r), lastEvent: e ? { seq: e.seq as number, at: e.at as string, event: JSON.parse(e.payload as string) as AgentEvent } : null };
      },
    },

    reminders: {
      get(id: string): Reminder | null {
        const r = db.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
        return r ? toReminder(r) : null;
      },
      list(status?: ReminderStatus): Reminder[] {
        const rows = status
          ? db.prepare('SELECT * FROM reminders WHERE status = ? ORDER BY due_at').all(status)
          : db.prepare('SELECT * FROM reminders ORDER BY due_at').all();
        return rows.map(toReminder);
      },
      create(r: NewReminder & { taskId?: string | null; offsetMin?: number | null; eventId?: string | null }): Reminder {
        const id = randomUUID();
        // сроки храним в UTC: тогда сравнение строк = сравнение времени
        db.prepare(`INSERT INTO reminders (id, text, due_at, repeat, status, created_at, task_id, offset_min, urgent, event_id) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`).run(
          id,
          r.text,
          new Date(r.dueAt).toISOString(),
          r.repeat ?? null,
          now(),
          r.taskId ?? null,
          r.offsetMin ?? null,
          r.urgent ? 1 : 0,
          r.eventId ?? null,
        );
        return this.get(id)!;
      },
      /** Напоминания события (5.3): моё событие (id) или вхождение подписки (occ:…). */
      ofEvent(eventId: string): Reminder[] {
        return db.prepare('SELECT * FROM reminders WHERE event_id = ? ORDER BY offset_min').all(eventId).map(toReminder);
      },
      /** Ключи напоминаний вхождений подписок (occ:…) — чтобы не создать второй раз. */
      occKeys(): Set<string> {
        return new Set(db.prepare(`SELECT event_id || '|' || offset_min AS k FROM reminders WHERE event_id LIKE 'occ:%'`).all().map((r) => r.k as string));
      },
      /** Напоминания задачи (5.2). */
      ofTask(taskId: string): Reminder[] {
        return db.prepare('SELECT * FROM reminders WHERE task_id = ? ORDER BY due_at').all(taskId).map(toReminder);
      },
      remove(id: string): boolean {
        return db.prepare('DELETE FROM reminders WHERE id = ?').run(id).changes > 0;
      },
      patch(id: string, p: ReminderPatch): Reminder | null {
        const cols = { text: 'text', dueAt: 'due_at', repeat: 'repeat', status: 'status', urgent: 'urgent' } as const;
        const keys = Object.keys(p) as (keyof ReminderPatch)[];
        const args = keys.map((k) => (k === 'dueAt' ? new Date(p.dueAt!).toISOString() : k === 'urgent' ? (p.urgent ? 1 : 0) : (p[k] ?? null))) as SQLInputValue[];
        const r = db.prepare(`UPDATE reminders SET ${keys.map((k) => `${cols[k]} = ?`).join(', ')} WHERE id = ?`).run(...args, id);
        return r.changes ? this.get(id) : null;
      },
      /** Ожидающие, срок которых наступил к `at`. */
      due(at: number): Reminder[] {
        return db.prepare(`SELECT * FROM reminders WHERE status = 'pending' AND due_at <= ? ORDER BY due_at`).all(new Date(at).toISOString()).map(toReminder);
      },
    },

    toolCalls: {
      add(c: Omit<ToolCall, 'id' | 'at'>): void {
        db.prepare('INSERT INTO tool_calls (job_id, agent, tool, input, result, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          c.jobId,
          c.agent,
          c.tool,
          c.input,
          c.result,
          c.reason,
          now(),
        );
      },
      list(jobId: string): ToolCall[] {
        return db
          .prepare('SELECT * FROM tool_calls WHERE job_id = ? ORDER BY id')
          .all(jobId)
          .map((r) => ({
            id: r.id as number,
            jobId: r.job_id as string,
            agent: r.agent as string,
            tool: r.tool as string,
            input: r.input as string,
            result: r.result as ToolCall['result'],
            reason: (r.reason as string | null) ?? null,
            at: r.at as string,
          }));
      },
    },

    /** Память агентов (6.4): индекс записей memory.md, два FTS (слова и триграммы), Forget, использование, консолидация. */
    memory: {
      insert(m: Omit<MemoryItem, 'lastUsedAt' | 'useCount' | 'createdAt'> & { createdAt?: string }): MemoryItem {
        db.prepare(
          `INSERT INTO memory_items (id, scope, type, text, about, importance, expires_at, source, source_job, source_task, trust, status, supersedes, pinned, edited_by_me, in_vault, noticed, tags, hash, vault_hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          m.id, m.scope, m.type, m.text, m.about, m.importance, m.expiresAt, m.source, m.sourceJob, m.sourceTask, m.trust, m.status, m.supersedes,
          m.pinned ? 1 : 0, m.editedByMe ? 1 : 0, m.inVault ? 1 : 0, m.noticed ? 1 : 0, m.tags.join(' '), m.hash, m.vaultHash, m.createdAt ?? now(),
        );
        return this.get(m.id)!;
      },
      get(id: string): MemoryItem | null {
        const r = db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id);
        return r ? toMemoryItem(r) : null;
      },
      hashOf(id: string): string {
        return (db.prepare('SELECT hash FROM memory_items WHERE id = ?').get(id)?.hash as string | undefined) ?? '';
      },
      /** Записи для экрана и проверок; без фильтра статуса — все, кроме забытых. */
      list(q: { scopes?: readonly string[] | undefined; status?: string | undefined; type?: string | undefined; about?: string | undefined; unusedSince?: string | undefined; limit?: number } = {}): MemoryItem[] {
        const where: string[] = [];
        const args: SQLInputValue[] = [];
        if (q.scopes) (where.push(`scope IN (${q.scopes.map(() => '?').join(', ') || "''"})`), args.push(...q.scopes));
        if (q.status === 'any') void 0;
        else if (q.status) (where.push('status = ?'), args.push(q.status));
        else where.push("status != 'forgotten'");
        if (q.type) (where.push('type = ?'), args.push(q.type));
        if (q.about) (where.push('about = ?'), args.push(q.about));
        if (q.unusedSince) (where.push('coalesce(last_used_at, created_at) < ?'), args.push(q.unusedSince));
        args.push(q.limit ?? 1_000);
        return db.prepare(`SELECT * FROM memory_items WHERE ${where.join(' AND ') || '1'} ORDER BY created_at DESC LIMIT ?`).all(...args).map(toMemoryItem);
      },
      /** Действующие (active, не истёкшие) записи scope'ов. */
      active(scopes: readonly string[], at = now()): MemoryItem[] {
        if (!scopes.length) return [];
        return db
          .prepare(`SELECT * FROM memory_items WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?) AND scope IN (${scopes.map(() => '?').join(', ')}) ORDER BY created_at`)
          .all(at, ...scopes)
          .map(toMemoryItem);
      },
      update(id: string, p: Partial<Pick<MemoryItem, 'text' | 'type' | 'about' | 'importance' | 'expiresAt' | 'status' | 'scope' | 'pinned' | 'editedByMe' | 'inVault' | 'noticed' | 'tags' | 'trust' | 'hash' | 'vaultHash'>>): MemoryItem | null {
        const cols: Record<string, string> = { text: 'text', type: 'type', about: 'about', importance: 'importance', expiresAt: 'expires_at', status: 'status', scope: 'scope', pinned: 'pinned', editedByMe: 'edited_by_me', inVault: 'in_vault', noticed: 'noticed', tags: 'tags', trust: 'trust', hash: 'hash', vaultHash: 'vault_hash' };
        const set: string[] = [];
        const args: SQLInputValue[] = [];
        for (const [k, v] of Object.entries(p)) {
          if (v === undefined || !cols[k]) continue;
          set.push(`${cols[k]} = ?`);
          args.push(typeof v === 'boolean' ? (v ? 1 : 0) : Array.isArray(v) ? v.join(' ') : (v as SQLInputValue));
        }
        if (set.length) db.prepare(`UPDATE memory_items SET ${set.join(', ')} WHERE id = ?`).run(...args, id);
        return this.get(id);
      },
      /**
       * Кандидаты поиска: слова (префиксы) и основы (триграммы), bm25 каждого индекса нормирован по выдаче в [0, 1],
       * берётся лучший. Только active и не истёкшие.
       */
      search(scopes: readonly string[], words: readonly string[], at = now()): { item: MemoryItem; bm25: number }[] {
        if (!scopes.length || !words.length) return [];
        const inScope = `m.scope IN (${scopes.map(() => '?').join(', ')}) AND m.status = 'active' AND (m.expires_at IS NULL OR m.expires_at > ?)`;
        const best = new Map<string, { item: MemoryItem; bm25: number }>();
        const run = (table: string, expr: string) => {
          if (!expr) return;
          let rows: Record<string, SQLInputValue>[] = [];
          try {
            rows = db.prepare(`SELECT m.*, bm25(${table}) AS rank FROM ${table} JOIN memory_items m ON m.rowid = ${table}.rowid WHERE ${table} MATCH ? AND ${inScope} ORDER BY rank LIMIT 200`).all(expr, ...scopes, at);
          } catch {
            return;
          }
          const top = Math.max(...rows.map((r) => -(r.rank as number)), 1e-9);
          for (const r of rows) {
            const n = Math.max(0, -(r.rank as number)) / top;
            const id = r.id as string;
            if ((best.get(id)?.bm25 ?? -1) < n) best.set(id, { item: toMemoryItem(r), bm25: n });
          }
        };
        run('memory_fts', words.map((w) => `"${w.replace(/"/g, '')}"*`).join(' OR '));
        const stems = [...new Set(words.filter((w) => w.length >= 4).map((w) => w.slice(0, Math.max(4, w.length - 2))))];
        run('memory_fts_tri', stems.map((w) => `"${w.replace(/"/g, '')}"`).join(' OR '));
        return [...best.values()];
      },
      use(ids: readonly string[], jobId: string | null, at = now()): void {
        for (const id of ids) {
          db.prepare('INSERT INTO memory_uses (memory_id, job_id, at) VALUES (?, ?, ?)').run(id, jobId, at);
          db.prepare('UPDATE memory_items SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?').run(at, id);
        }
      },
      tombstone(hash: string, scope: string, at = now()): void {
        db.prepare('INSERT INTO memory_tombstones (hash, scope, forgotten_at) VALUES (?, ?, ?) ON CONFLICT(hash, scope) DO UPDATE SET forgotten_at = excluded.forgotten_at').run(hash, scope, at);
      },
      tombstoned(hash: string, scope: string, since: string): boolean {
        return !!db.prepare('SELECT 1 FROM memory_tombstones WHERE hash = ? AND scope = ? AND forgotten_at > ?').get(hash, scope, since);
      },
      /** Перенесённые из старой таблицы записи без хеша (досчитать при старте). */
      unhashed(): { id: string; text: string }[] {
        return db.prepare("SELECT id, text FROM memory_items WHERE hash = '' AND status != 'forgotten'").all().map((r) => ({ id: r.id as string, text: r.text as string }));
      },
      /** Сколько за неделю: новые, слитые, истёкшие, вопросы (строка недельного обзора). */
      stats(since: string): { added: number; pending: number } {
        const added = db.prepare("SELECT count(*) AS n FROM memory_items WHERE created_at >= ? AND status != 'forgotten'").get(since)!.n as number;
        const pending = db.prepare("SELECT count(*) AS n FROM memory_items WHERE status = 'pending'").get()!.n as number;
        return { added, pending };
      },
      addReview(r: { id: string; scope: string; changes: unknown; applied: unknown }): void {
        db.prepare('INSERT INTO memory_reviews (id, scope, created_at, changes, applied) VALUES (?, ?, ?, ?, ?)').run(r.id, r.scope, now(), JSON.stringify(r.changes), JSON.stringify(r.applied));
      },
      reviews(q: { status?: string; since?: string } = {}): MemoryReview[] {
        const rows = q.status
          ? db.prepare('SELECT * FROM memory_reviews WHERE status = ? ORDER BY created_at DESC').all(q.status)
          : db.prepare('SELECT * FROM memory_reviews WHERE created_at >= ? ORDER BY created_at DESC').all(q.since ?? '');
        return rows.map(toReview);
      },
      review(id: string): MemoryReview | null {
        const r = db.prepare('SELECT * FROM memory_reviews WHERE id = ?').get(id);
        return r ? toReview(r) : null;
      },
      setReview(id: string, changes: unknown, status: 'pending' | 'done'): void {
        db.prepare('UPDATE memory_reviews SET changes = ?, status = ? WHERE id = ?').run(JSON.stringify(changes), status, id);
      },
    },

    handoffs: {
      /** Новая версия handoff задачи; возвращает её номер. */
      add(h: { taskId: string; jobId: string; agent: string; engine?: string | null; content: string }): number {
        const version = ((db.prepare('SELECT max(version) AS v FROM handoffs WHERE task_id = ?').get(h.taskId)?.v as number | null) ?? 0) + 1;
        db.prepare('INSERT INTO handoffs (task_id, version, job_id, agent, engine, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          h.taskId,
          version,
          h.jobId,
          h.agent,
          h.engine ?? null,
          h.content,
          now(),
        );
        return version;
      },
      latest(taskId: string): Handoff | null {
        const r = db.prepare('SELECT * FROM handoffs WHERE task_id = ? ORDER BY version DESC LIMIT 1').get(taskId);
        return r
          ? { version: r.version as number, jobId: r.job_id as string, content: r.content as string, agent: r.agent as string, engine: (r.engine as string | null) ?? null, createdAt: r.created_at as string }
          : null;
      },
    },

    approvals: {
      get(id: string): Approval | null {
        const r = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
        return r ? toApproval(r) : null;
      },
      list(status?: ApprovalStatus): Approval[] {
        const rows = status
          ? db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY created_at').all(status)
          : db.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 100').all();
        return rows.map(toApproval);
      },
      create(a: {
        jobId: string;
        agent: string;
        kind: Approval['kind'];
        text: string;
        details?: string | undefined;
        options?: string[] | undefined;
        execute?: Approval['execute'] | undefined;
        expiresAt: string;
        taskId?: string | null;
        cls?: Approval['cls'];
        category?: string | null;
        reason?: string | null;
        fingerprint?: string | null;
      }): Approval {
        const id = randomUUID();
        db.prepare(
          `INSERT INTO approvals (id, job_id, agent, kind, text, details, options, execute, status, created_at, expires_at, task_id, class, category, reason, fingerprint)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id, a.jobId, a.agent, a.kind, a.text, a.details ?? null, a.options ? JSON.stringify(a.options) : null, a.execute ?? null, now(), a.expiresAt,
          a.taskId ?? null, a.cls ?? null, a.category ?? null, a.reason ?? null, a.fingerprint ?? null,
        );
        return this.get(id)!;
      },
      fingerprint(id: string): string | null {
        return (db.prepare('SELECT fingerprint FROM approvals WHERE id = ?').get(id)?.fingerprint as string | null) ?? null;
      },
      byTask(taskId: string): Approval[] {
        return db.prepare('SELECT * FROM approvals WHERE task_id = ? ORDER BY created_at DESC').all(taskId).map(toApproval);
      },
      /** Итог исполнения после одобрения (робот-браузер): его увидит агент. */
      setOutcome(id: string, outcome: string): Approval | null {
        db.prepare('UPDATE approvals SET outcome = ? WHERE id = ?').run(outcome, id);
        return this.get(id);
      },
      /** Закрыть ожидающий запрос; null — его уже закрыли (ответ, тайм-аут). */
      resolve(id: string, status: Exclude<ApprovalStatus, 'pending'>, answer: string | null, scope: 'once' | 'task' | null = null): Approval | null {
        const r = db.prepare(`UPDATE approvals SET status = ?, answer = ?, scope = ?, answered_at = ? WHERE id = ? AND status = 'pending'`).run(status, answer, scope, now(), id);
        return r.changes ? this.get(id) : null;
      },
      /** Ожидающие запуска `jobId` → запаркованы: запуск отпущен, ответ продолжит задачу. */
      park(jobId: string, onlyId?: string): Approval[] {
        if (onlyId) {
          db.prepare('UPDATE approvals SET parked_at = ? WHERE id = ? AND job_id = ? AND parked_at IS NULL').run(now(), onlyId, jobId);
          return [this.get(onlyId)!];
        }
        // предложения правок vault (5.1) агент не ждёт: ответ приходит ему во входящие, без продолжения запуска
        const ids = db.prepare(`SELECT id FROM approvals WHERE status = 'pending' AND job_id = ? AND parked_at IS NULL AND coalesce(category, '') != 'vault_write'`).all(jobId);
        db.prepare(`UPDATE approvals SET parked_at = ? WHERE status = 'pending' AND job_id = ? AND parked_at IS NULL AND coalesce(category, '') != 'vault_write'`).run(now(), jobId);
        return ids.map((r) => this.get(r.id as string)!);
      },
      /** Решённые вопросы и одобрения запуска — для продолжения после парковки. */
      byJob(jobId: string): Approval[] {
        return db.prepare('SELECT * FROM approvals WHERE job_id = ? ORDER BY created_at').all(jobId).map(toApproval);
      },
      /** Все ожидающие запуска `jobId` → cancelled (запуск отменён или упал). */
      cancel(jobId: string): Approval[] {
        const rows = db.prepare(`SELECT id FROM approvals WHERE status = 'pending' AND job_id = ? AND coalesce(category, '') != 'vault_write'`).all(jobId);
        return rows.map((r) => this.resolve(r.id as string, 'cancelled', null)).filter((a): a is Approval => !!a);
      },
    },

    epicEvents: {
      add(epicId: string, text: string): void {
        db.prepare('INSERT INTO epic_events (epic_id, text, created_at) VALUES (?, ?, ?)').run(epicId, text, now());
      },
      pending(epicId: string): { id: number; text: string; createdAt: string }[] {
        return db
          .prepare('SELECT id, text, created_at FROM epic_events WHERE epic_id = ? AND job_id IS NULL ORDER BY id')
          .all(epicId)
          .map((r) => ({ id: r.id as number, text: r.text as string, createdAt: r.created_at as string }));
      },
      /** Эпики, у которых есть неразобранные события. */
      epicsWithPending(): string[] {
        return db.prepare('SELECT DISTINCT epic_id FROM epic_events WHERE job_id IS NULL').all().map((r) => r.epic_id as string);
      },
      consume(epicId: string, jobId: string): void {
        db.prepare('UPDATE epic_events SET job_id = ? WHERE epic_id = ? AND job_id IS NULL').run(jobId, epicId);
      },
    },

    findings: {
      add(r: Omit<FindingsReport, 'id' | 'createdAt'>): FindingsReport {
        const id = randomUUID();
        db.prepare('INSERT INTO findings_reports (id, task_id, job_id, agent, summary, findings, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          id, r.taskId, r.jobId, r.agent, r.summary, JSON.stringify(r.findings), now(),
        );
        return this.byTask(r.taskId).find((x) => x.id === id)!;
      },
      byTask(taskId: string): FindingsReport[] {
        return db
          .prepare('SELECT * FROM findings_reports WHERE task_id = ? ORDER BY created_at, rowid')
          .all(taskId)
          .map(toReport);
      },
    },

    grants: {
      list(taskId: string): { id: number; category: string; fingerprint: string | null; used: boolean }[] {
        return db
          .prepare('SELECT id, category, fingerprint, used FROM grants WHERE task_id = ? ORDER BY id')
          .all(taskId)
          .map((r) => ({ id: r.id as number, category: r.category as string, fingerprint: (r.fingerprint as string | null) ?? null, used: r.used === 1 }));
      },
      add(taskId: string, category: string, fingerprint: string | null): void {
        db.prepare('INSERT INTO grants (task_id, category, fingerprint, created_at) VALUES (?, ?, ?, ?)').run(taskId, category, fingerprint, now());
      },
      /** Грант once сработал — больше не действует. */
      use(taskId: string, fingerprint: string): void {
        db.prepare('UPDATE grants SET used = 1 WHERE id = (SELECT id FROM grants WHERE task_id = ? AND fingerprint = ? AND used = 0 ORDER BY id LIMIT 1)').run(taskId, fingerprint);
      },
    },

    push: {
      save(s: { endpoint: string; keys: { p256dh: string; auth: string }; userAgent?: string | undefined }): void {
        db.prepare(
          `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, created_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent`,
        ).run(s.endpoint, s.keys.p256dh, s.keys.auth, s.userAgent ?? null, now());
      },
      remove(endpoint: string): void {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
      },
      list(): { endpoint: string; keys: { p256dh: string; auth: string } }[] {
        return db
          .prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions')
          .all()
          .map((r) => ({ endpoint: r.endpoint as string, keys: { p256dh: r.p256dh as string, auth: r.auth as string } }));
      },
    },

    engineRaw: {
      list(jobId: string): { engine: string; exitCode: number | null; tail: string; createdAt: string }[] {
        return db
          .prepare('SELECT engine, exit_code, tail, created_at FROM engine_raw WHERE job_id = ? ORDER BY id')
          .all(jobId)
          .map((r) => ({ engine: r.engine as string, exitCode: (r.exit_code as number | null) ?? null, tail: r.tail as string, createdAt: r.created_at as string }));
      },
    },

    engines: {
      list(): EngineState[] {
        return db.prepare('SELECT * FROM engine_state ORDER BY engine').all().map(toEngineState);
      },
      set(s: Omit<EngineState, 'updatedAt'>): void {
        db.prepare(
          `INSERT INTO engine_state (engine, state, reset_at, reason, source, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (engine) DO UPDATE SET state = excluded.state, reset_at = excluded.reset_at, reason = excluded.reason,
             source = excluded.source, updated_at = excluded.updated_at`,
        ).run(s.engine, s.state, s.resetAt, s.reason, s.source, now());
      },
    },

    attachments: {
      add(a: Pick<Attachment, 'sha256' | 'gitBlob' | 'size' | 'mime' | 'name' | 'origName' | 'agentId' | 'metaStripped'>): Attachment {
        const id = randomUUID();
        db.prepare(
          `INSERT INTO attachments (id, sha256, git_blob, size, mime, name, orig_name, agent_id, status, meta_stripped, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
        ).run(id, a.sha256, a.gitBlob, a.size, a.mime, a.name, a.origName, a.agentId, a.metaStripped ? 1 : 0, now());
        return this.get(id)!;
      },
      get(id: string): Attachment | null {
        const r = db.prepare('SELECT * FROM attachments WHERE id = ?').get(id);
        return r ? toAttachment(r) : null;
      },
      list(f: { agent?: string | undefined; task?: string | undefined; status?: string | undefined } = {}): Attachment[] {
        const where: string[] = [];
        const args: SQLInputValue[] = [];
        if (f.agent) where.push('agent_id = ?'), args.push(f.agent);
        if (f.task) where.push('task_id = ?'), args.push(f.task);
        if (f.status) where.push('status = ?'), args.push(f.status);
        return db.prepare(`SELECT * FROM attachments ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, rowid LIMIT 200`).all(...args).map(toAttachment);
      },
      /** Что получает запуск задачи: всё, что я отправил (ready / delivered). */
      forTask(taskId: string): Attachment[] {
        return db.prepare("SELECT * FROM attachments WHERE task_id = ? AND status IN ('ready', 'delivered') ORDER BY created_at, rowid").all(taskId).map(toAttachment);
      },
      /** Send: черновик → ready в задаче (имя уже уникально в ней). */
      bind(id: string, taskId: string, name: string): Attachment | null {
        db.prepare("UPDATE attachments SET task_id = ?, name = ?, status = 'ready' WHERE id = ? AND status = 'draft'").run(taskId, name, id);
        return this.get(id);
      },
      setStatus(id: string, status: AttachmentStatus): Attachment | null {
        db.prepare('UPDATE attachments SET status = ? WHERE id = ?').run(status, id);
        return this.get(id);
      },
      delivered(id: string): Attachment | null {
        db.prepare("UPDATE attachments SET status = 'delivered', delivered_at = coalesce(delivered_at, ?) WHERE id = ? AND status IN ('ready', 'delivered')").run(now(), id);
        return this.get(id);
      },
      allowCommit(id: string): void {
        db.prepare('UPDATE attachments SET commit_allowed = 1 WHERE id = ?').run(id);
      },
      removeDraft(id: string): boolean {
        return db.prepare("DELETE FROM attachments WHERE id = ? AND status = 'draft'").run(id).changes > 0;
      },
      uploadedSince(since: string): number {
        return db.prepare('SELECT count(*) AS n FROM attachments WHERE created_at >= ?').get(since)?.n as number;
      },
      /** Сколько места занимают блобы, на которые ещё есть живые ссылки. */
      totalBytes(): number {
        return (db.prepare("SELECT coalesce(sum(size), 0) AS n FROM (SELECT DISTINCT sha256, size FROM attachments WHERE status NOT IN ('expired', 'rejected'))").get()?.n as number) ?? 0;
      },
      /** Есть ли ещё живая ссылка на блоб. */
      blobInUse(sha256: string): boolean {
        return !!db.prepare("SELECT 1 FROM attachments WHERE sha256 = ? AND status NOT IN ('expired', 'rejected')").get(sha256);
      },
      /** Черновики старше `before` → expired. */
      expireDrafts(before: string): Attachment[] {
        const rows = db.prepare("SELECT * FROM attachments WHERE status = 'draft' AND created_at < ?").all(before).map(toAttachment);
        db.prepare("UPDATE attachments SET status = 'expired' WHERE status = 'draft' AND created_at < ?").run(before);
        return rows;
      },
      /** Блобы без живых ссылок: все строки expired / rejected или их задачи закрыты раньше `closedBefore`. Строки → expired. */
      releaseBlobs(closedBefore: string): string[] {
        const live = `SELECT 1 FROM attachments b LEFT JOIN tasks t ON t.id = b.task_id WHERE b.sha256 = a.sha256 AND b.status IN ('draft', 'ready', 'delivered')
          AND (b.task_id IS NULL OR t.status NOT IN ('done', 'cancelled') OR t.updated_at >= ?)`;
        const shas = db.prepare(`SELECT DISTINCT a.sha256 FROM attachments a WHERE a.status != 'expired' AND NOT EXISTS (${live})`).all(closedBefore).map((r) => r.sha256 as string);
        for (const sha of shas) db.prepare("UPDATE attachments SET status = 'expired' WHERE sha256 = ? AND status != 'rejected'").run(sha);
        return shas;
      },
    },

    celebrations: {
      /** Новый праздник; null — у задачи такой уже был (один на задачу и вид). */
      add(c: Omit<Celebration, 'id' | 'createdAt' | 'shownAt'>): Celebration | null {
        const id = randomUUID();
        const r = db.prepare('INSERT OR IGNORE INTO celebrations (id, agent_id, task_id, kind, reasons, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, c.agentId, c.taskId, c.kind, JSON.stringify(c.reasons), now());
        return r.changes ? toCelebration(db.prepare('SELECT * FROM celebrations WHERE id = ?').get(id)!) : null;
      },
      list(limit = 50, unseen = false): Celebration[] {
        return db
          .prepare(`SELECT * FROM celebrations ${unseen ? 'WHERE shown_at IS NULL' : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
          .all(limit)
          .map(toCelebration);
      },
      shown(id: string): boolean {
        return db.prepare('UPDATE celebrations SET shown_at = ? WHERE id = ? AND shown_at IS NULL').run(now(), id).changes > 0;
      },
      /** Праздники агента (без зумис) начиная с `since` — для лимитов. */
      since(agent: string, since: string): string[] {
        return db.prepare("SELECT created_at FROM celebrations WHERE agent_id = ? AND kind != 'zoomies' AND created_at >= ? ORDER BY created_at").all(agent, since).map((r) => r.created_at as string);
      },
      hasFor(taskId: string): boolean {
        return !!db.prepare("SELECT 1 FROM celebrations WHERE task_id = ? AND kind != 'zoomies'").get(taskId);
      },
    },

    easter: {
      get(key: string): string | null {
        return (db.prepare('SELECT value FROM easter_state WHERE key = ?').get(key)?.value as string | undefined) ?? null;
      },
      set(key: string, value: string): void {
        db.prepare('INSERT INTO easter_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
      },
    },

    janitor: {
      log(e: { kind: string; target: string; reason: string; bytes?: number | undefined; ok: boolean; error?: string | undefined }): void {
        db.prepare('INSERT INTO janitor_log (at, kind, target, reason, bytes, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?)').run(now(), e.kind, e.target, e.reason, e.bytes ?? null, e.ok ? 1 : 0, e.error ?? null);
      },
      list(limit = 50): { at: string; kind: string; target: string; reason: string; bytes: number | null; ok: boolean; error: string | null }[] {
        return db
          .prepare('SELECT * FROM janitor_log ORDER BY id DESC LIMIT ?')
          .all(limit)
          .map((r) => ({ at: r.at as string, kind: r.kind as string, target: r.target as string, reason: r.reason as string, bytes: (r.bytes as number | null) ?? null, ok: r.ok === 1, error: (r.error as string | null) ?? null }));
      },
      /** Уже убрано (успешная запись в журнале). */
      done(kind: string, target: string): boolean {
        return !!db.prepare('SELECT 1 FROM janitor_log WHERE kind = ? AND target = ? AND ok = 1').get(kind, target);
      },
      /** Сырые логи запусков, закончившихся до `before`: сколько запусков затронет. */
      oldJobs(before: string): number {
        return db.prepare('SELECT count(*) AS n FROM jobs WHERE finished_at IS NOT NULL AND finished_at < ? AND (id IN (SELECT job_id FROM events) OR id IN (SELECT job_id FROM engine_raw) OR id IN (SELECT job_id FROM tool_calls))').get(before)?.n as number;
      },
      /** Удалить события, сырой вывод и вызовы инструментов старых запусков; сами запуски (итоги) остаются. */
      purgeLogs(before: string): number {
        const ids = `SELECT id FROM jobs WHERE finished_at IS NOT NULL AND finished_at < ?`;
        let n = 0;
        for (const t of ['events', 'engine_raw', 'tool_calls']) n += Number(db.prepare(`DELETE FROM ${t} WHERE job_id IN (${ids})`).run(before).changes);
        return n;
      },
    },

    /** Группы сессий: только название и порядок. */
    sessionGroups: {
      list(): SessionGroup[] {
        return db.prepare('SELECT * FROM session_groups ORDER BY position, created_at').all().map((r) => ({ id: r.id as string, name: r.name as string, position: r.position as number, createdAt: r.created_at as string }));
      },
      create(name: string): SessionGroup {
        const id = randomUUID();
        const position = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM session_groups').get()?.p as number;
        db.prepare('INSERT INTO session_groups (id, name, position, created_at) VALUES (?, ?, ?, ?)').run(id, name, position, now());
        return this.list().find((g) => g.id === id)!;
      },
      rename(id: string, name: string): boolean {
        return db.prepare('UPDATE session_groups SET name = ? WHERE id = ?').run(name, id).changes > 0;
      },
      /** Меняет группу местами с соседней; на краю списка ничего не делает. */
      move(id: string, dir: -1 | 1): boolean {
        const all = this.list();
        const i = all.findIndex((g) => g.id === id);
        const other = all[i + dir];
        if (i < 0 || !other) return false;
        const me = all[i]!;
        return db.prepare('UPDATE session_groups SET position = CASE id WHEN ? THEN ? ELSE ? END WHERE id IN (?, ?)').run(me.id, other.position, me.position, me.id, other.id).changes > 0;
      },
      /** Сессии группы уходят в «Без группы» (ON DELETE SET NULL). */
      remove(id: string): boolean {
        return db.prepare('DELETE FROM session_groups WHERE id = ?').run(id).changes > 0;
      },
    },

    /** Сессии чата: строка + скрытая задача chat-s-<id>; сообщения и поиск. */
    sessions: {
      get(id: string): Session | null {
        const r = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
        return r ? toSession(r) : null;
      },
      /** Сессия скрытой задачи chat-s-<id>; не сессия или сессия удалена — null. */
      ofTask(taskId: string): Session | null {
        return taskId.startsWith('chat-s-') ? this.get(taskId.slice('chat-s-'.length)) : null;
      },
      list(): Session[] {
        return db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all().map(toSession);
      },
      create(f: NewSession): Session {
        const id = randomUUID();
        const ts = now();
        db.exec('BEGIN');
        try {
          ensureTask(`chat-s-${id}`, f.title, 'me');
          db.prepare(
            `INSERT INTO sessions (id, task_id, title, group_id, engine, model, effort, mode, machine_id, repo_path, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(id, `chat-s-${id}`, f.title, f.groupId ?? null, f.engine, f.model, f.effort, f.mode ?? 'edit', f.machineId ?? null, f.repoPath ?? '', ts, ts);
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
        return this.get(id)!;
      },
      update(id: string, p: SessionPatch): Session | null {
        const keys = Object.keys(p) as (keyof SessionPatch)[];
        if (keys.length) db.prepare(`UPDATE sessions SET ${keys.map((k) => `${SESSION_COLS[k]} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...(keys.map((k) => p[k] ?? null) as SQLInputValue[]), now(), id);
        return this.get(id);
      },
      /** Сообщения уходят каскадом, строки поиска — вручную; скрытая задача и запуски остаются журналом. */
      remove(id: string): boolean {
        db.prepare('DELETE FROM session_search WHERE session_id = ?').run(id);
        return db.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes > 0;
      },
      addMessage(sessionId: string, role: 'user' | 'assistant', text: string, jobId: string | null = null): SessionMessage {
        const id = randomUUID();
        const ts = now();
        db.prepare('INSERT INTO session_messages (id, session_id, role, text, job_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, sessionId, role, text, jobId, ts);
        db.prepare('INSERT INTO session_search (message_id, session_id, text) VALUES (?, ?, ?)').run(id, sessionId, text);
        db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(ts, sessionId);
        return { id, sessionId, role, text, jobId, createdAt: ts };
      },
      messages(sessionId: string): SessionMessage[] {
        return db.prepare('SELECT * FROM session_messages WHERE session_id = ? ORDER BY created_at, rowid').all(sessionId).map((r) => ({ id: r.id as string, sessionId: r.session_id as string, role: r.role as 'user' | 'assistant', text: r.text as string, jobId: (r.job_id as string | null) ?? null, createdAt: r.created_at as string }));
      },
      /** Название содержит запрос, либо слово в тексте сообщений начинается с него (FTS5, без морфологии). */
      search(q: string): Session[] {
        const fts = ftsQuery(q);
        if (!fts) return [];
        const hits = new Set(db.prepare('SELECT DISTINCT session_id FROM session_search WHERE session_search MATCH ?').all(fts).map((r) => r.session_id as string));
        const needle = q.trim().toLowerCase(); // lower() в SQLite не знает кириллицу — название сверяем здесь
        return this.list().filter((s) => hits.has(s.id) || s.title.toLowerCase().includes(needle));
      },
    },

    /** Мои todo (5.2): строки tasks с assignee = 'me'. Логика сроков и повторов — в todos.ts. */
    todos: {
      get(id: string): TodoRow | null {
        const r = db.prepare(`SELECT * FROM tasks WHERE id = ? AND assignee = 'me' AND id NOT LIKE 'chat-%'`).get(id);
        return r ? toTodoRow(r) : null;
      },
      /** Все мои, кроме отменённых и служебных чатов. */
      list(): TodoRow[] {
        return db.prepare(`SELECT * FROM tasks WHERE assignee = 'me' AND kind = 'task' AND status != 'cancelled' AND id NOT LIKE 'chat-%' ORDER BY due_at IS NULL, due_at, created_at`).all().map(toTodoRow);
      },
      create(t: TodoFields & { title: string; createdBy: string }): TodoRow {
        const ts = now();
        const id = randomUUID();
        db.prepare(
          `INSERT INTO tasks (id, title, details, assignee, kind, status, priority, strong, due_at, due_date, due_time, repeat, repeat_from, list, created_by, created_at, updated_at)
           VALUES (?, ?, ?, 'me', 'task', 'backlog', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, t.title, t.details ?? '', t.priority ?? 'normal', t.dueAt ?? null, t.dueDate ?? null, t.dueTime ?? null, t.repeat ?? null, t.repeatFrom ?? 'schedule', t.list ?? 'inbox', t.createdBy, ts, ts);
        return this.get(id)!;
      },
      update(id: string, p: TodoFields): TodoRow | null {
        const keys = Object.keys(p) as (keyof typeof TODO_COLS)[];
        if (keys.length) db.prepare(`UPDATE tasks SET ${keys.map((k) => `${TODO_COLS[k]} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND assignee = 'me'`).run(...(keys.map((k) => p[k] ?? null) as SQLInputValue[]), now(), id);
        return this.get(id);
      },
      remove(id: string): boolean {
        db.prepare('DELETE FROM reminders WHERE task_id = ?').run(id);
        db.prepare('DELETE FROM task_completions WHERE task_id = ?').run(id);
        return db.prepare(`DELETE FROM tasks WHERE id = ? AND assignee = 'me' AND id NOT LIKE 'chat-%'`).run(id).changes > 0;
      },
      addCompletion(taskId: string, occurrenceDate: string | null, prev: object, at = now()): void {
        db.prepare('INSERT INTO task_completions (task_id, occurrence_date, completed_at, prev) VALUES (?, ?, ?, ?)').run(taskId, occurrenceDate, at, JSON.stringify(prev));
      },
      lastCompletion(taskId: string): Completion | null {
        const r = db.prepare('SELECT * FROM task_completions WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(taskId);
        return r ? { id: r.id as number, taskId: r.task_id as string, occurrenceDate: (r.occurrence_date as string | null) ?? null, completedAt: r.completed_at as string, prev: r.prev as string } : null;
      },
      removeCompletion(id: number): void {
        db.prepare('DELETE FROM task_completions WHERE id = ?').run(id);
      },
      completionCount(taskId: string): number {
        return db.prepare('SELECT count(*) AS n FROM task_completions WHERE task_id = ?').get(taskId)?.n as number;
      },
      /** Выполненные с момента `since` (вхождения повторяющихся — тоже). */
      completedSince(since: string): (TodoRow & { occurrenceDate: string | null; doneAt: string })[] {
        return db
          .prepare(`SELECT t.*, c.occurrence_date AS occ, c.completed_at AS done_at FROM task_completions c JOIN tasks t ON t.id = c.task_id WHERE c.completed_at >= ? ORDER BY c.completed_at DESC`)
          .all(since)
          .map((r) => ({ ...toTodoRow(r), occurrenceDate: (r.occ as string | null) ?? null, doneAt: r.done_at as string }));
      },
      /** Старые мои задачи со сроком без местной даты (до 5.2). */
      withoutLocalDue(): TodoRow[] {
        return db.prepare(`SELECT * FROM tasks WHERE assignee = 'me' AND due_at IS NOT NULL AND due_date IS NULL`).all().map(toTodoRow);
      },
    },

    /** Пуши, отложенные до конца тихих часов или из-за лимита частоты (5.2). */
    outbox: {
      add(m: { tag: string | null; kind: string; title: string; body: string; url: string | null; flushAfter: string; at?: string }): void {
        if (m.tag) db.prepare('DELETE FROM push_outbox WHERE tag = ?').run(m.tag); // дубли по tag схлопываются
        db.prepare('INSERT INTO push_outbox (tag, kind, title, body, url, flush_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(m.tag, m.kind, m.title, m.body, m.url, m.flushAfter, m.at ?? now());
      },
      /** Есть ли что отправлять к моменту `at`: самое раннее flush_after. */
      dueAt(): string | null {
        return (db.prepare('SELECT min(flush_after) AS t FROM push_outbox').get()?.t as string | null) ?? null;
      },
      /** Забрать всё (и удалить); старше `staleBefore` — выбросить. */
      take(staleBefore: string): { kind: string; title: string; body: string; url: string | null }[] {
        db.prepare('DELETE FROM push_outbox WHERE created_at < ?').run(staleBefore);
        const rows = db.prepare('SELECT kind, title, body, url FROM push_outbox ORDER BY id').all() as { kind: string; title: string; body: string; url: string | null }[];
        db.prepare('DELETE FROM push_outbox').run();
        return rows;
      },
    },

    settings: {
      get(key: string): string | null {
        return (db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value as string | undefined) ?? null;
      },
      set(key: string, value: string): void {
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
      },
    },

    /** Бриф и недельный обзор (5.5). */
    briefs: {
      get(date: string, kind: BriefKind): BriefRow | null {
        const r = db.prepare('SELECT * FROM briefs WHERE date = ? AND kind = ?').get(date, kind);
        return r ? toBrief(r) : null;
      },
      /** Вставить или заменить бриф дня (pushed_at сохраняется). */
      put(b: Omit<BriefRow, 'pushedAt' | 'journalStatus' | 'createdAt'>, at = now()): BriefRow {
        db.prepare(
          `INSERT INTO briefs (date, kind, data_json, intro, intro_source, text_md, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (date, kind) DO UPDATE SET data_json = excluded.data_json, intro = excluded.intro, intro_source = excluded.intro_source, text_md = excluded.text_md, created_at = excluded.created_at`,
        ).run(b.date, b.kind, JSON.stringify(b.data), b.intro, b.introSource, b.textMd, at);
        return this.get(b.date, b.kind)!;
      },
      setPushed(date: string, kind: BriefKind, at = now()): void {
        db.prepare('UPDATE briefs SET pushed_at = ? WHERE date = ? AND kind = ?').run(at, date, kind);
      },
      setJournal(date: string, kind: BriefKind, status: string): void {
        db.prepare('UPDATE briefs SET journal_status = ? WHERE date = ? AND kind = ?').run(status, date, kind);
      },
      list(limit: number): BriefRow[] {
        return db.prepare('SELECT * FROM briefs ORDER BY date DESC, kind LIMIT ?').all(limit).map(toBrief);
      },
    },

    /** Дашборд Activity (6.5): журнал событий, дневные итоги метрик, сэмплы здоровья. */
    activity: {
      log(kind: string, subject = '', detail = '', at = now()): void {
        db.prepare('INSERT INTO activity_log (at, kind, subject, detail) VALUES (?, ?, ?, ?)').run(at, kind, subject, detail);
      },
      /** SQL метрики из каталога (код, не ввод): передаются только те именованные параметры, что в нём есть. */
      query(sql: string, params: Record<string, string | number>): Row[] {
        const used = new Set([...sql.matchAll(/\$(\w+)/g)].map((m) => m[1]!));
        return db.prepare(sql).all(Object.fromEntries(Object.entries(params).filter(([k]) => used.has(k))));
      },
      /** Пересчёт дня целиком: старое прочь, новое — в одной транзакции (повтор даёт то же самое). */
      replaceDay(day: string, rows: { metric: string; dim: string; value: number }[]): void {
        db.exec('BEGIN');
        try {
          db.prepare('DELETE FROM daily_stats WHERE day = ?').run(day);
          const ins = db.prepare('INSERT INTO daily_stats (day, metric, dim, value) VALUES (?, ?, ?, ?) ON CONFLICT (day, metric, dim) DO UPDATE SET value = value + excluded.value');
          for (const r of rows) ins.run(day, r.metric, r.dim, r.value);
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
      stats(from: string, to: string): { day: string; metric: string; dim: string; value: number }[] {
        return db.prepare('SELECT day, metric, dim, value FROM daily_stats WHERE day >= ? AND day <= ? ORDER BY day').all(from, to) as { day: string; metric: string; dim: string; value: number }[];
      },
      /** 400 дней хватит. */
      sweep(before: string): void {
        db.prepare('DELETE FROM daily_stats WHERE day < ?').run(before);
      },
      /** Самая ранняя отметка истории — начало бэкфилла. */
      firstAt(): string | null {
        return (db.prepare(`SELECT min(t) AS t FROM (SELECT min(created_at) AS t FROM tasks UNION ALL SELECT min(created_at) FROM jobs UNION ALL SELECT min(date) FROM money_entries)`).get()?.t as string | null) ?? null;
      },
      /** Журнал за окно (Why it stalled). */
      logs(kinds: string[], from: string, to: string): { at: string; kind: string; subject: string; detail: string }[] {
        return db.prepare(`SELECT at, kind, subject, detail FROM activity_log WHERE kind IN (${kinds.map(() => '?').join(', ')}) AND at >= ? AND at < ? ORDER BY at, id`).all(...kinds, from, to) as { at: string; kind: string; subject: string; detail: string }[];
      },
      sample(at: string, values: Record<string, number>): void {
        db.prepare('INSERT INTO health_samples (at, hourly, json) VALUES (?, 0, ?)').run(at, JSON.stringify(values));
      },
      samples(from: string): { at: string; values: Record<string, number> }[] {
        return db.prepare('SELECT at, json FROM health_samples WHERE at >= ? ORDER BY at').all(from).map((r) => ({ at: r.at as string, values: JSON.parse(r.json as string) as Record<string, number> }));
      },
      /** Сэмплы старше `fold` — в часовые средние; часовые старше `drop` — прочь. */
      compactSamples(fold: string, drop: string): void {
        db.exec('BEGIN');
        try {
          const rows = db.prepare('SELECT at, json FROM health_samples WHERE hourly = 0 AND at < ? ORDER BY at').all(fold);
          const hours = new Map<string, Record<string, number>[]>();
          for (const r of rows) {
            const h = `${(r.at as string).slice(0, 13)}:00:00.000Z`;
            hours.set(h, [...(hours.get(h) ?? []), JSON.parse(r.json as string) as Record<string, number>]);
          }
          const ins = db.prepare('INSERT INTO health_samples (at, hourly, json) VALUES (?, 1, ?)');
          for (const [h, vs] of hours) {
            const keys = [...new Set(vs.flatMap((v) => Object.keys(v)))];
            ins.run(h, JSON.stringify(Object.fromEntries(keys.map((k) => {
              const xs = vs.map((v) => v[k]).filter((x): x is number => typeof x === 'number');
              return [k, Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100];
            }))));
          }
          db.prepare('DELETE FROM health_samples WHERE hourly = 0 AND at < ?').run(fold);
          db.prepare('DELETE FROM health_samples WHERE at < ?').run(drop);
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
    },

    /** Тревоги (6.5): по одной открытой на key; закрытые — история. */
    alerts: {
      active(): AlertRow[] {
        return db.prepare(`SELECT * FROM alerts WHERE status != 'resolved' ORDER BY opened_at DESC`).all().map(toAlert);
      },
      recent(limit: number): AlertRow[] {
        return db.prepare('SELECT * FROM alerts ORDER BY opened_at DESC LIMIT ?').all(limit).map(toAlert);
      },
      get(id: string): AlertRow | null {
        const r = db.prepare('SELECT * FROM alerts WHERE id = ?').get(id);
        return r ? toAlert(r) : null;
      },
      /** Последний пуш по правилу: повтор не чаще раза в 12 ч. */
      lastPush(rule: string): string | null {
        return (db.prepare('SELECT max(pushed_at) AS t FROM alerts WHERE rule = ?').get(rule)?.t as string | null) ?? null;
      },
      open(a: { rule: string; key: string; severity: string; text: string; at: string }): AlertRow {
        const id = randomUUID();
        db.prepare(`INSERT INTO alerts (id, rule, key, severity, text, status, opened_at) VALUES (?, ?, ?, ?, ?, 'open', ?)`).run(id, a.rule, a.key, a.severity, a.text, a.at);
        return this.get(id)!;
      },
      update(id: string, f: { text?: string; severity?: string; status?: 'open' | 'snoozed' | 'resolved'; resolvedAt?: string; snoozedUntil?: string | null; pushedAt?: string }): AlertRow | null {
        const cols = { text: 'text', severity: 'severity', status: 'status', resolvedAt: 'resolved_at', snoozedUntil: 'snoozed_until', pushedAt: 'pushed_at' } as const;
        const set = (Object.keys(f) as (keyof typeof cols)[]).filter((k) => f[k] !== undefined);
        if (set.length) db.prepare(`UPDATE alerts SET ${set.map((k) => `${cols[k]} = ?`).join(', ')} WHERE id = ?`).run(...set.map((k) => f[k] ?? null), id);
        return this.get(id);
      },
    },

    /** Несколько записей атомарно (Accept срока: todo + напоминания + событие). Вложенные tx не поддерживаются. */
    tx<T>(fn: () => T): T {
      db.exec('BEGIN');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },

    /** Legal (5.6): документы на разбор и предложенные сроки. */
    legal: {
      addDoc(d: Omit<LegalDocument, 'id' | 'createdAt' | 'reviewedAt' | 'notePath'>): LegalDocument {
        const id = `doc_${randomUUID().slice(0, 8)}`;
        db.prepare('INSERT INTO legal_documents (id, task_id, attachment_id, sha256, name, kind, pages, text_json, masked, original_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          id, d.taskId, d.attachmentId, d.sha256, d.name, d.kind, d.pages, d.text ? JSON.stringify(d.text) : null, d.masked, d.originalPath, now(),
        );
        return this.doc(id)!;
      },
      doc(id: string): LegalDocument | null {
        const r = db.prepare('SELECT * FROM legal_documents WHERE id = ?').get(id);
        return r ? toLegalDoc(r) : null;
      },
      docsOfTask(taskId: string): LegalDocument[] {
        return db.prepare('SELECT * FROM legal_documents WHERE task_id = ? ORDER BY created_at').all(taskId).map(toLegalDoc);
      },
      /** Последний разобранный документ с этим содержимым (повтор — предложить открыть заметку). */
      reviewedBySha(sha256: string): LegalDocument | null {
        const r = db.prepare('SELECT * FROM legal_documents WHERE sha256 = ? AND reviewed_at IS NOT NULL ORDER BY reviewed_at DESC LIMIT 1').get(sha256);
        return r ? toLegalDoc(r) : null;
      },
      reviewed(id: string, notePath: string, at = now()): void {
        db.prepare('UPDATE legal_documents SET note_path = ?, reviewed_at = ? WHERE id = ?').run(notePath, at, id);
      },
      propose(p: Omit<DeadlineProposal, 'id' | 'status' | 'decidedDate' | 'comment' | 'todoId' | 'eventId' | 'createdAt' | 'decidedAt'>): DeadlineProposal {
        const id = `dl_${randomUUID().slice(0, 8)}`;
        db.prepare(
          `INSERT INTO deadline_proposals (id, document_id, note_path, agent_id, job_id, title, kind, anchor_json, rule_json, roll, dave_date, calc_date, safe_date, explanation_json, quote, page, confidence, note, flags, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, p.documentId, p.notePath, p.agentId, p.jobId, p.title, p.kind, JSON.stringify(p.anchor), JSON.stringify(p.rule), p.roll, p.daveDate, p.calcDate, p.safeDate, JSON.stringify(p.explanation), p.quote, p.page, p.confidence, p.note, p.flags.join(','), now());
        return this.proposal(id)!;
      },
      proposal(id: string): DeadlineProposal | null {
        const r = db.prepare('SELECT * FROM deadline_proposals WHERE id = ?').get(id);
        return r ? toProposalRow(r) : null;
      },
      proposals(status?: DeadlineProposal['status']): DeadlineProposal[] {
        const rows = status ? db.prepare('SELECT * FROM deadline_proposals WHERE status = ? ORDER BY created_at DESC LIMIT 200').all(status) : db.prepare('SELECT * FROM deadline_proposals ORDER BY created_at DESC LIMIT 200').all();
        return rows.map(toProposalRow);
      },
      /** Решение: только из pending (повторный клик — null). */
      decide(id: string, d: { status: 'accepted' | 'rejected'; decidedDate?: string | null; comment?: string | null; todoId?: string | null; eventId?: string | null }, at = now()): DeadlineProposal | null {
        const ok = db
          .prepare(`UPDATE deadline_proposals SET status = ?, decided_date = ?, comment = ?, todo_id = ?, event_id = ?, decided_at = ? WHERE id = ? AND status = 'pending'`)
          .run(d.status, d.decidedDate ?? null, d.comment ?? null, d.todoId ?? null, d.eventId ?? null, at, id).changes;
        return ok ? this.proposal(id) : null;
      },
      /** Принятые сроки, чьи todo ещё не выполнены, в окне [from, to]. */
      openAccepted(from: string, to: string): (DeadlineProposal & { todoStatus: string })[] {
        return db
          .prepare(
            `SELECT p.*, t.status AS todo_status FROM deadline_proposals p JOIN tasks t ON t.id = p.todo_id
             WHERE p.status = 'accepted' AND p.decided_date >= ? AND p.decided_date <= ? AND t.status NOT IN ('done', 'cancelled') ORDER BY p.decided_date`,
          )
          .all(from, to)
          .map((r) => ({ ...toProposalRow(r), todoStatus: r.todo_status as string }));
      },
    },

    /** Робот-браузер (6.2): шаги агентов (14 дней) и статусы сайтов. */
    browser: {
      step(x: { taskId: string | null; jobId: string; agent: string; tool: string; site: string | null; target: string | null; result: string; shot: string | null }): BrowserStep {
        const id = randomUUID();
        db.prepare('INSERT INTO browser_steps (id, task_id, job_id, agent, at, tool, site, target, result, shot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, x.taskId, x.jobId, x.agent, now(), x.tool, x.site, x.target, x.result, x.shot);
        return { id, ...x, at: now() };
      },
      steps(q: { taskId?: string | undefined; limit: number }): BrowserStep[] {
        const rows = q.taskId
          ? db.prepare('SELECT * FROM browser_steps WHERE task_id = ? ORDER BY at, rowid LIMIT ?').all(q.taskId, q.limit)
          : db.prepare('SELECT * FROM (SELECT rowid AS r, * FROM browser_steps ORDER BY at DESC, rowid DESC LIMIT ?) ORDER BY at, r').all(q.limit);
        return rows.map((r) => ({
          id: r.id as string, taskId: (r.task_id as string | null) ?? null, jobId: r.job_id as string, agent: r.agent as string, at: r.at as string, tool: r.tool as string,
          site: (r.site as string | null) ?? null, target: (r.target as string | null) ?? null, result: r.result as string, shot: (r.shot as string | null) ?? null,
        }));
      },
      /** Старше `before` — прочь; возвращает файлы скриншотов, которые надо удалить. */
      sweep(before: string): string[] {
        const shots = db.prepare('SELECT shot FROM browser_steps WHERE at < ? AND shot IS NOT NULL').all(before).map((r) => r.shot as string);
        db.prepare('DELETE FROM browser_steps WHERE at < ?').run(before);
        return shots;
      },
      sites(): { site: string; status: string; checkedAt: string | null; connectedAt: string | null; since: string | null }[] {
        return db.prepare('SELECT * FROM browser_sites').all().map((r) => ({ site: r.site as string, status: r.status as string, checkedAt: (r.checked_at as string | null) ?? null, connectedAt: (r.connected_at as string | null) ?? null, since: (r.status_since as string | null) ?? null }));
      },
      setSite(site: string, status: 'connected' | 'logged_out' | 'disconnected'): void {
        const t = now();
        db.prepare(
          `INSERT INTO browser_sites (site, status, checked_at, connected_at, status_since) VALUES (?, ?, ?, CASE WHEN ? = 'connected' THEN ? END, ?)
           ON CONFLICT(site) DO UPDATE SET status = excluded.status, checked_at = excluded.checked_at,
             connected_at = CASE WHEN excluded.status = 'connected' AND browser_sites.status != 'connected' THEN excluded.checked_at ELSE browser_sites.connected_at END,
             status_since = CASE WHEN excluded.status != browser_sites.status THEN excluded.checked_at ELSE coalesce(browser_sites.status_since, excluded.checked_at) END`,
        ).run(site, status, t, status, t, t);
      },
    },

    /** Голос (6.1): метрики распознавания без текста. */
    voice: {
      add(v: { id: string; device: string; durationMs: number; engine: string | null; model: string | null; language: string | null; latencyMs: number; outcome: string }, at = now()): void {
        db.prepare('INSERT INTO voice_requests (id, at, device, duration_ms, engine, model, language, latency_ms, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(v.id, at, v.device, v.durationMs, v.engine, v.model, v.language, v.latencyMs, v.outcome);
      },
      list(limit = 100): { id: string; at: string; device: string; durationMs: number; engine: string | null; model: string | null; language: string | null; latencyMs: number; outcome: string }[] {
        return db.prepare('SELECT * FROM voice_requests ORDER BY at DESC LIMIT ?').all(limit).map((r) => ({
          id: r.id as string, at: r.at as string, device: r.device as string, durationMs: r.duration_ms as number, engine: (r.engine as string | null) ?? null,
          model: (r.model as string | null) ?? null, language: (r.language as string | null) ?? null, latencyMs: r.latency_ms as number, outcome: r.outcome as string,
        }));
      },
    },

    /** Learn: расписание карточек из Learning/<Deck>/Cards.md (сами карточки — в vault). */
    learn: {
      /** Карточки одного файла: новые добавляются, изменённые обновляются, пропавшие из файла — suspended. */
      sync(path: string, cards: { id: string; deck: string; kind: string; front: string; back: string }[]): void {
        const put = db.prepare(
          `INSERT INTO learn_cards (id, deck, path, kind, front, back) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET deck = excluded.deck, path = excluded.path, kind = excluded.kind,
             bad = CASE WHEN learn_cards.front = excluded.front AND learn_cards.back = excluded.back THEN learn_cards.bad ELSE 0 END,
             front = excluded.front, back = excluded.back, suspended = 0`,
        );
        db.exec('BEGIN');
        try {
          for (const c of cards) put.run(c.id, c.deck, path, c.kind, c.front, c.back);
          const ids = JSON.stringify(cards.map((c) => c.id));
          db.prepare('UPDATE learn_cards SET suspended = 1 WHERE path = ? AND id NOT IN (SELECT value FROM json_each(?))').run(path, ids);
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
      /** Файлы, которых больше нет: их карточки — suspended. */
      dropPathsExcept(paths: string[]): void {
        db.prepare('UPDATE learn_cards SET suspended = 1 WHERE path NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(paths));
      },
      get(id: string): LearnCardRow | null {
        const r = db.prepare('SELECT * FROM learn_cards WHERE id = ?').get(id);
        return r ? toLearnCard(r) : null;
      },
      /** Пора повторить (due ≤ until), без новых. */
      due(until: string): LearnCardRow[] {
        return db.prepare('SELECT * FROM learn_cards WHERE suspended = 0 AND bad = 0 AND state_json IS NOT NULL AND due <= ? ORDER BY due').all(until).map(toLearnCard);
      },
      /** Ещё не показанные, в порядке файла по колодам. */
      fresh(limit: number): LearnCardRow[] {
        return db.prepare('SELECT * FROM learn_cards WHERE suspended = 0 AND bad = 0 AND state_json IS NULL ORDER BY rowid LIMIT ?').all(limit).map(toLearnCard);
      },
      introducedSince(iso: string): number {
        return (db.prepare('SELECT count(*) AS n FROM learn_cards WHERE introduced_at >= ?').get(iso)?.n as number) ?? 0;
      },
      decks(): { deck: string; total: number; fresh: number }[] {
        return db
          .prepare('SELECT deck, count(*) AS total, sum(state_json IS NULL) AS fresh FROM learn_cards WHERE suspended = 0 AND bad = 0 GROUP BY deck ORDER BY deck')
          .all()
          .map((r) => ({ deck: r.deck as string, total: r.total as number, fresh: r.fresh as number }));
      },
      review(id: string, state: string, due: string, rating: number, ms: number | null, at: string): void {
        db.prepare('UPDATE learn_cards SET state_json = ?, due = ?, introduced_at = coalesce(introduced_at, ?) WHERE id = ?').run(state, due, at, id);
        db.prepare('INSERT INTO learn_reviews (card_id, at, rating, ms) VALUES (?, ?, ?, ?)').run(id, at, rating, ms);
      },
      markBad(id: string): void {
        db.prepare('UPDATE learn_cards SET bad = 1 WHERE id = ?').run(id);
      },
      /** Ответы за период (для сводки недели): карточка, колода, оценка, был ли это первый показ. */
      reviewsSince(iso: string): { cardId: string; deck: string; front: string; at: string; rating: number; first: boolean }[] {
        return db
          .prepare(
            `SELECT r.card_id, c.deck, c.front, r.at, r.rating,
               NOT EXISTS (SELECT 1 FROM learn_reviews p WHERE p.card_id = r.card_id AND p.at < r.at) AS first
             FROM learn_reviews r JOIN learn_cards c ON c.id = r.card_id WHERE r.at >= ? ORDER BY r.at`,
          )
          .all(iso)
          .map((r) => ({ cardId: r.card_id as string, deck: r.deck as string, front: r.front as string, at: r.at as string, rating: r.rating as number, first: r.first === 1 }));
      },
      /** Сколько карточек колоды уже держится долго (stability ≥ 21 дня). */
      mature(): { deck: string; n: number }[] {
        return db
          .prepare("SELECT deck, count(*) AS n FROM learn_cards WHERE suspended = 0 AND bad = 0 AND state_json IS NOT NULL AND json_extract(state_json, '$.stability') >= 21 GROUP BY deck")
          .all()
          .map((r) => ({ deck: r.deck as string, n: r.n as number }));
      },
      /** Для Tutor: новые за период и те, что я забываю (≥ 2 «Again» за период). */
      recent(deck: string | null, since: string): { added: LearnCardRow[]; forgotten: LearnCardRow[] } {
        const d = deck ?? null;
        const added = db.prepare('SELECT * FROM learn_cards WHERE introduced_at >= ? AND (? IS NULL OR deck = ?) AND suspended = 0 ORDER BY introduced_at').all(since, d, d).map(toLearnCard);
        const forgotten = db
          .prepare(
            `SELECT c.* FROM learn_cards c JOIN learn_reviews r ON r.card_id = c.id
             WHERE r.at >= ? AND r.rating = 1 AND (? IS NULL OR c.deck = ?) AND c.suspended = 0 GROUP BY c.id HAVING count(*) >= 2`,
          )
          .all(since, d, d)
          .map(toLearnCard);
        return { added, forgotten };
      },
    },

    /** Acc (5.7): категории, правила «магазин → категория», записи учёта. */
    money: {
      categories(): MoneyCategory[] {
        return db.prepare('SELECT * FROM money_categories ORDER BY sort, id').all().map(toCategory);
      },
      category(id: string): MoneyCategory | null {
        const r = db.prepare('SELECT * FROM money_categories WHERE id = ?').get(id);
        return r ? toCategory(r) : null;
      },
      putCategory(c: MoneyCategory): void {
        db.prepare(
          `INSERT INTO money_categories (id, label, space, weekly_limit_cents, monthly_cap_cents, keywords_json, sort) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET label = excluded.label, space = excluded.space, weekly_limit_cents = excluded.weekly_limit_cents, monthly_cap_cents = excluded.monthly_cap_cents, keywords_json = excluded.keywords_json, sort = excluded.sort`,
        ).run(c.id, c.label, c.space, c.weeklyLimitCents, c.monthlyCapCents, JSON.stringify(c.keywords), c.sort);
      },
      rule(merchant: string): { category: string; tag: string | null; learnedFrom: string } | null {
        const r = db.prepare('SELECT * FROM merchant_rules WHERE merchant = ?').get(merchant);
        return r ? { category: r.category as string, tag: (r.tag as string | null) ?? null, learnedFrom: r.learned_from as string } : null;
      },
      setRule(merchant: string, category: string, tag: string | null, from: 'me' | 'bob'): void {
        db.prepare(
          `INSERT INTO merchant_rules (merchant, category, tag, learned_from, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (merchant) DO UPDATE SET category = excluded.category, tag = excluded.tag, learned_from = excluded.learned_from, updated_at = excluded.updated_at`,
        ).run(merchant, category, tag, from, now());
      },
      add(e: NewMoneyEntry): MoneyEntry {
        const id = `m_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const row = { currency: 'EUR', fx: false, payment: 'unknown', flags: [], ...e } as Record<string, unknown>;
        const keys = Object.keys(row).filter((k) => k in MONEY_COLS);
        db.prepare(`INSERT INTO money_entries (id, created_at, ${keys.map((k) => MONEY_COLS[k]).join(', ')}) VALUES (?, ?, ${keys.map(() => '?').join(', ')})`).run(id, now(), ...keys.map((k) => moneyValue(k, row[k])));
        return this.get(id)!;
      },
      get(id: string): MoneyEntry | null {
        const r = db.prepare('SELECT * FROM money_entries WHERE id = ?').get(id);
        return r ? toEntry(r) : null;
      },
      update(id: string, p: Partial<NewMoneyEntry> & { decidedAt?: string | null }): MoneyEntry | null {
        const keys = Object.keys(p).filter((k) => k in MONEY_COLS);
        if (keys.length) db.prepare(`UPDATE money_entries SET ${keys.map((k) => `${MONEY_COLS[k]} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => moneyValue(k, (p as Record<string, unknown>)[k])), id);
        return this.get(id);
      },
      remove(id: string): boolean {
        return db.prepare('DELETE FROM money_entries WHERE id = ?').run(id).changes > 0;
      },
      list(q: { from?: string | undefined; to?: string | undefined; category?: string | undefined; tag?: string | undefined; status?: string | undefined; importId?: string | undefined; limit?: number | undefined }): MoneyEntry[] {
        const where: string[] = [];
        const args: SQLInputValue[] = [];
        if (q.from) (where.push('date >= ?'), args.push(q.from));
        if (q.to) (where.push('date <= ?'), args.push(q.to));
        if (q.category) (where.push('category = ?'), args.push(q.category));
        if (q.tag) (where.push('tag = ?'), args.push(q.tag));
        if (q.status) (where.push('status = ?'), args.push(q.status));
        if (q.importId) (where.push('import_id = ?'), args.push(q.importId));
        return db
          .prepare(`SELECT * FROM money_entries ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY date DESC, created_at DESC LIMIT ?`)
          .all(...args, q.limit ?? 2_000)
          .map(toEntry);
      },
      /** Per account: the first and last day imported, and how many entries (rejected ones not counted). */
      coverage(): Record<string, { from: string; to: string; entries: number }> {
        const rows = db.prepare("SELECT account, min(date) AS f, max(date) AS t, count(*) AS n FROM money_entries WHERE account IS NOT NULL AND status != 'rejected' GROUP BY account").all();
        return Object.fromEntries(rows.map((r) => [r.account as string, { from: r.f as string, to: r.t as string, entries: r.n as number }]));
      },
      hasCsvRow(hash: string): boolean {
        return !!db.prepare(`SELECT 1 FROM money_entries WHERE csv_row_hash = ? AND status != 'rejected'`).get(hash);
      },
      /** Чек или ручная запись с той же суммой ±2 дня, ещё не связанная с выпиской. */
      matchReceipt(amountEurCents: number, from: string, to: string): MoneyEntry | null {
        const r = db
          .prepare(`SELECT * FROM money_entries WHERE source != 'csv' AND status IN ('accepted', 'draft') AND amount_eur_cents = ? AND date >= ? AND date <= ? AND linked_entry_id IS NULL ORDER BY date LIMIT 1`)
          .get(amountEurCents, from, to);
        return r ? toEntry(r) : null;
      },
    },

    /** Запуски агентов, закончившиеся после момента (ночь для брифа, неделя для обзора). */
    finishedJobs(since: string, until: string = now()): { id: string; status: string; agent: string; title: string; strong: boolean }[] {
      return db
        .prepare(
          `SELECT j.id, j.status, t.assignee AS agent, t.title, t.strong FROM jobs j JOIN tasks t ON t.id = j.task_id
           WHERE j.finished_at >= ? AND j.finished_at < ? AND j.status IN ('done', 'failed') AND t.id NOT LIKE 'brief-%' AND t.id NOT LIKE 'chat-%' ORDER BY j.finished_at`,
        )
        .all(since, until)
        .map((r) => ({ id: r.id as string, status: r.status as string, agent: r.agent as string, title: r.title as string, strong: r.strong === 1 }));
    },
    findingsSince(since: string): FindingsReport[] {
      return db.prepare('SELECT * FROM findings_reports WHERE created_at >= ? ORDER BY created_at').all(since).map(toReport);
    },

    /** Календарь (5.3): подписки, их вхождения, мои события, скрытые события подписок. */
    cal: {
      sources(): CalSourceRow[] {
        return db.prepare('SELECT * FROM calendar_sources ORDER BY created_at').all().map(toCalSource);
      },
      source(id: string): CalSourceRow | null {
        const r = db.prepare('SELECT * FROM calendar_sources WHERE id = ?').get(id);
        return r ? toCalSource(r) : null;
      },
      createSource(s: Pick<CalSourceRow, 'name' | 'kind' | 'urlEnc' | 'urlHint' | 'agentVisibility' | 'defaultReminderMin'>): CalSourceRow {
        const id = randomUUID();
        db.prepare('INSERT INTO calendar_sources (id, name, kind, url_enc, url_hint, agent_visibility, default_reminder_min, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          id, s.name, s.kind, s.urlEnc, s.urlHint, s.agentVisibility, s.defaultReminderMin, now(),
        );
        return this.source(id)!;
      },
      updateSource(id: string, p: CalSourceFields): CalSourceRow | null {
        const keys = Object.keys(p) as (keyof typeof CAL_SOURCE_COLS)[];
        if (keys.length) db.prepare(`UPDATE calendar_sources SET ${keys.map((k) => `${CAL_SOURCE_COLS[k]} = ?`).join(', ')} WHERE id = ?`).run(...(keys.map((k) => (typeof p[k] === 'boolean' ? (p[k] ? 1 : 0) : (p[k] ?? null))) as SQLInputValue[]), id);
        return this.source(id);
      },
      removeSource(id: string): boolean {
        db.prepare(`DELETE FROM reminders WHERE event_id LIKE ?`).run(`occ:${id}:%`);
        return db.prepare('DELETE FROM calendar_sources WHERE id = ?').run(id).changes > 0;
      },
      /** Заменить вхождения источника одной транзакцией. */
      replaceOccurrences(sourceId: string, items: Occurrence[]): void {
        db.exec('BEGIN');
        try {
          db.prepare('DELETE FROM calendar_occurrences WHERE source_id = ?').run(sourceId);
          const ins = db.prepare(
            'INSERT INTO calendar_occurrences (source_id, uid, recurrence_id, start_at, end_at, all_day, start_date, end_date, title, location, description, status, transp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          );
          for (const o of items) ins.run(sourceId, o.uid, o.recurrenceId, o.startAt, o.endAt, o.allDay ? 1 : 0, o.startDate, o.endDate, o.title, o.location, o.description, o.status, o.transp);
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
      /** Вхождения включённых подписок, пересекающие [from, to), без скрытых. */
      occurrences(from: string, to: string): CalOccRow[] {
        return db
          .prepare(
            `SELECT o.* FROM calendar_occurrences o JOIN calendar_sources s ON s.id = o.source_id
             WHERE s.enabled = 1 AND o.start_at < ? AND o.end_at > ?
               AND NOT EXISTS (SELECT 1 FROM calendar_hidden h WHERE h.source_id = o.source_id AND h.uid = o.uid)
             ORDER BY o.start_at`,
          )
          .all(to, from)
          .map(toOcc);
      },
      stats(sourceId: string): { events: number; from: string | null; to: string | null } {
        const r = db.prepare('SELECT count(*) AS n, min(start_date) AS a, max(end_date) AS b FROM calendar_occurrences WHERE source_id = ?').get(sourceId)!;
        return { events: r.n as number, from: (r.a as string | null) ?? null, to: (r.b as string | null) ?? null };
      },
      hide(sourceId: string, uid: string): void {
        db.prepare('INSERT INTO calendar_hidden (source_id, uid) VALUES (?, ?) ON CONFLICT DO NOTHING').run(sourceId, uid);
      },
      events(): CalEventRow[] {
        return db.prepare('SELECT * FROM cal_events ORDER BY start_date, start_time').all().map(toCalEvent);
      },
      event(id: string): CalEventRow | null {
        const r = db.prepare('SELECT * FROM cal_events WHERE id = ?').get(id);
        return r ? toCalEvent(r) : null;
      },
      createEvent(e: Omit<CalEventRow, 'id' | 'exdates' | 'createdAt' | 'updatedAt'>): CalEventRow {
        const id = randomUUID();
        const ts = now();
        db.prepare('INSERT INTO cal_events (id, title, start_date, start_time, end_date, end_time, repeat, location, notes, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          id, e.title, e.startDate, e.startTime, e.endDate, e.endTime, e.repeat, e.location, e.notes, e.createdBy, ts, ts,
        );
        return this.event(id)!;
      },
      updateEvent(id: string, p: CalEventFields): CalEventRow | null {
        const keys = Object.keys(p) as (keyof typeof CAL_EVENT_COLS)[];
        if (keys.length) db.prepare(`UPDATE cal_events SET ${keys.map((k) => `${CAL_EVENT_COLS[k]} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...(keys.map((k) => (k === 'exdates' ? JSON.stringify(p.exdates) : (p[k] ?? null))) as SQLInputValue[]), now(), id);
        return this.event(id);
      },
      removeEvent(id: string): boolean {
        db.prepare('DELETE FROM reminders WHERE event_id = ?').run(id);
        return db.prepare('DELETE FROM cal_events WHERE id = ?').run(id).changes > 0;
      },
    },

    /** Vault (5.1): индекс поиска, предложения, аудит, счётчики запуска, журнал синхронизации. */
    vault: {
      index(path: string, title: string, body: string, zone: string): void {
        db.prepare('DELETE FROM vault_fts WHERE path = ?').run(path);
        db.prepare('INSERT INTO vault_fts (path, title, body, zone) VALUES (?, ?, ?, ?)').run(path, title, body, zone);
      },
      unindex(path: string): void {
        const like = `${path.replace(/[\\%_]/g, '\\$&')}/%`;
        db.prepare("DELETE FROM vault_fts WHERE path = ? OR path LIKE ? ESCAPE '\\'").run(path, like);
        db.prepare("DELETE FROM vault_notes WHERE path = ? OR path LIKE ? ESCAPE '\\'").run(path, like);
        db.prepare(`DELETE FROM vault_links WHERE "from" = ? OR "from" LIKE ? ESCAPE '\\'`).run(path, like);
      },
      clearIndex(): void {
        db.prepare('DELETE FROM vault_fts').run();
        db.prepare('DELETE FROM vault_notes').run();
        db.prepare('DELETE FROM vault_links').run();
      },
      /** Имя и aliases заметки (5.4) — для [[, разрешения ссылок и Recent; не-md файлы — без aliases. */
      setNote(path: string, aliases: string[], mtime: string): void {
        const base = path.split('/').pop()!;
        const name = (/\.md$/i.test(base) ? base.slice(0, -3) : base).toLowerCase();
        db.prepare('INSERT INTO vault_notes (path, name, aliases, mtime) VALUES (?, ?, ?, ?) ON CONFLICT (path) DO UPDATE SET name = excluded.name, aliases = excluded.aliases, mtime = excluded.mtime').run(path, name, JSON.stringify(aliases), mtime);
      },
      notes(): { path: string; aliases: string[]; mtime: string | null }[] {
        return db.prepare('SELECT path, aliases, mtime FROM vault_notes').all().map((r) => ({ path: r.path as string, aliases: JSON.parse(r.aliases as string) as string[], mtime: (r.mtime as string | null) ?? null }));
      },
      recent(limit: number): { path: string; mtime: string }[] {
        return db.prepare(`SELECT path, mtime FROM vault_notes WHERE path LIKE '%.md' ESCAPE '\\' ORDER BY mtime DESC LIMIT ?`).all(limit) as { path: string; mtime: string }[];
      },
      setLinks(from: string, links: { name: string; heading: string | null; block: string | null; embed: boolean; line: number; context: string }[]): void {
        db.prepare('DELETE FROM vault_links WHERE "from" = ?').run(from);
        const ins = db.prepare('INSERT INTO vault_links ("from", to_name, heading, block, embed, line, context) VALUES (?, ?, ?, ?, ?, ?, ?)');
        for (const l of links) ins.run(from, l.name, l.heading, l.block, l.embed ? 1 : 0, l.line, l.context.slice(0, 200));
      },
      linksFrom(path: string): VaultLinkRow[] {
        return db.prepare('SELECT * FROM vault_links WHERE "from" = ? ORDER BY line').all(path).map(toLink);
      },
      /** Кандидаты на backlink: имя, хвост пути или alias совпадают без учёта регистра; точное разрешение — в коде. */
      linksTo(names: string[]): VaultLinkRow[] {
        if (!names.length) return [];
        const lower = names.map((n) => n.toLowerCase());
        const where = lower.map(() => `lower(to_name) = ? OR lower(to_name) LIKE ? ESCAPE '\\'`).join(' OR ');
        return db
          .prepare(`SELECT * FROM vault_links WHERE ${where} ORDER BY "from", line`)
          .all(...lower.flatMap((n) => [n, `%/${n.replace(/[\\%_]/g, '\\$&')}`]))
          .map(toLink);
      },
      /** Все ссылки — для переименования (кто ссылается на файл). */
      allLinks(): VaultLinkRow[] {
        return db.prepare('SELECT * FROM vault_links').all().map(toLink);
      },
      indexSize(): number {
        return db.prepare('SELECT count(*) AS n FROM vault_fts').get()!.n as number;
      },
      /** zones: null — без фильтра (владелец); список — только эти зоны, фильтр в самом запросе. */
      search(q: string, zones: string[] | null, limit: number): { path: string; title: string; snippet: string; zone: string }[] {
        const expr = ftsQuery(q);
        if (!expr || (zones && !zones.length)) return [];
        const zf = zones ? ` AND zone IN (${zones.map(() => '?').join(', ')})` : '';
        return db
          .prepare(`SELECT path, title, zone, snippet(vault_fts, 2, '', '', '…', 40) AS snippet FROM vault_fts WHERE vault_fts MATCH ?${zf} ORDER BY rank LIMIT ?`)
          .all(expr, ...(zones ?? []), limit)
          .map((r) => ({ path: r.path as string, title: r.title as string, zone: r.zone as string, snippet: String(r.snippet ?? '').slice(0, 300) }));
      },
      audit(a: Omit<VaultAuditRow, 'id' | 'at'>, at = now()): void {
        db.prepare('INSERT INTO vault_audit (at, who, op, path, zone, hash_before, hash_after, job_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(at, a.who, a.op, a.path, a.zone, a.hashBefore, a.hashAfter, a.jobId);
      },
      auditList(who: string | null, limit: number): VaultAuditRow[] {
        const rows = who ? db.prepare('SELECT * FROM vault_audit WHERE who = ? ORDER BY id DESC LIMIT ?').all(who, limit) : db.prepare('SELECT * FROM vault_audit ORDER BY id DESC LIMIT ?').all(limit);
        return rows.map((r) => ({ id: r.id as number, at: r.at as string, who: r.who as string, op: r.op as string, path: r.path as string, zone: (r.zone as string | null) ?? null, hashBefore: (r.hash_before as string | null) ?? null, hashAfter: (r.hash_after as string | null) ?? null, jobId: (r.job_id as string | null) ?? null }));
      },
      pruneAudit(before: string): number {
        return Number(db.prepare('DELETE FROM vault_audit WHERE at < ?').run(before).changes);
      },
      /** Прибавить к счётчикам запуска и вернуть итог. */
      count(jobId: string, d: { reads?: number; bytes?: number; writes?: number; imageBytes?: number }): VaultCounters {
        db.prepare(
          `INSERT INTO vault_counters (job_id, reads, read_bytes, writes, image_bytes) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (job_id) DO UPDATE SET reads = reads + excluded.reads, read_bytes = read_bytes + excluded.read_bytes, writes = writes + excluded.writes, image_bytes = image_bytes + excluded.image_bytes`,
        ).run(jobId, d.reads ?? 0, d.bytes ?? 0, d.writes ?? 0, d.imageBytes ?? 0);
        return counters(db.prepare('SELECT * FROM vault_counters WHERE job_id = ?').get(jobId));
      },
      counters(jobId: string): VaultCounters {
        return counters(db.prepare('SELECT * FROM vault_counters WHERE job_id = ?').get(jobId));
      },
      propose(p: Pick<VaultProposal, 'agentId' | 'jobId' | 'path' | 'baseHash' | 'content' | 'reason'>): VaultProposal {
        const id = randomUUID();
        db.prepare('INSERT INTO vault_proposals (id, agent_id, job_id, path, base_hash, content, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, p.agentId, p.jobId, p.path, p.baseHash, p.content, p.reason, now());
        return this.proposal(id)!;
      },
      proposal(id: string): VaultProposal | null {
        const r = db.prepare('SELECT * FROM vault_proposals WHERE id = ?').get(id);
        return r ? toProposal(r) : null;
      },
      proposalByApproval(approvalId: string): VaultProposal | null {
        const r = db.prepare('SELECT * FROM vault_proposals WHERE approval_id = ?').get(approvalId);
        return r ? toProposal(r) : null;
      },
      linkApproval(id: string, approvalId: string): void {
        db.prepare('UPDATE vault_proposals SET approval_id = ? WHERE id = ?').run(approvalId, id);
      },
      decide(id: string, status: VaultProposal['status'], comment: string | null): VaultProposal | null {
        db.prepare(`UPDATE vault_proposals SET status = ?, comment = ?, decided_at = ? WHERE id = ? AND status = 'pending'`).run(status, comment, now(), id);
        return this.proposal(id);
      },
      proposals(status?: VaultProposal['status']): VaultProposal[] {
        const rows = status ? db.prepare('SELECT * FROM vault_proposals WHERE status = ? ORDER BY created_at DESC LIMIT 200').all(status) : db.prepare('SELECT * FROM vault_proposals ORDER BY created_at DESC LIMIT 200').all();
        return rows.map(toProposal);
      },
      syncLog(kind: 'ok' | 'conflict' | 'error', text: string): void {
        db.prepare('INSERT INTO vault_sync_log (at, kind, text) VALUES (?, ?, ?)').run(now(), kind, text);
      },
      syncEntries(limit = 20): { at: string; kind: string; text: string }[] {
        return db.prepare(`SELECT at, kind, text FROM vault_sync_log WHERE kind != 'ok' ORDER BY id DESC LIMIT ?`).all(limit) as { at: string; kind: string; text: string }[];
      },
    },

    machines: {
      online(h: Hello): void {
        db.prepare(`INSERT INTO activity_log (at, kind, subject, detail) SELECT ?, 'machine', ?, 'online' WHERE NOT EXISTS (SELECT 1 FROM machines WHERE id = ? AND online = 1)`).run(now(), h.machineId, h.machineId);
        db.prepare(
          `INSERT INTO machines (id, name, platform, roots, engines, online, last_seen_at) VALUES (?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT (id) DO UPDATE SET name = excluded.name, platform = excluded.platform, roots = excluded.roots,
             engines = excluded.engines, online = 1, last_seen_at = excluded.last_seen_at`,
        ).run(h.machineId, h.name, h.platform, JSON.stringify(h.roots), JSON.stringify(h.engines), now());
      },
      seen(id: string): void {
        db.prepare('UPDATE machines SET last_seen_at = ? WHERE id = ?').run(now(), id);
      },
      offline(id: string): void {
        db.prepare(`INSERT INTO activity_log (at, kind, subject, detail) SELECT ?, 'machine', id, 'offline' FROM machines WHERE id = ? AND online = 1`).run(now(), id);
        db.prepare('UPDATE machines SET online = 0 WHERE id = ?').run(id);
      },
      /** При старте: соединений ещё нет, значит никто не online. */
      allOffline(): void {
        db.prepare(`INSERT INTO activity_log (at, kind, subject, detail) SELECT ?, 'machine', id, 'offline' FROM machines WHERE online = 1`).run(now());
        db.exec('UPDATE machines SET online = 0');
      },
      list(): Machine[] {
        return db.prepare('SELECT * FROM machines ORDER BY id').all().map(toMachine);
      },
    },
  };
}

export type Db = ReturnType<typeof openDb>;

export interface AlertRow {
  id: string;
  rule: string;
  key: string;
  severity: 'info' | 'warn' | 'urgent';
  text: string;
  status: 'open' | 'snoozed' | 'resolved';
  openedAt: string;
  resolvedAt: string | null;
  snoozedUntil: string | null;
  pushedAt: string | null;
}
const toAlert = (r: Row): AlertRow => ({
  id: r.id as string,
  rule: r.rule as string,
  key: r.key as string,
  severity: r.severity as AlertRow['severity'],
  text: r.text as string,
  status: r.status as AlertRow['status'],
  openedAt: r.opened_at as string,
  resolvedAt: (r.resolved_at as string | null) ?? null,
  snoozedUntil: (r.snoozed_until as string | null) ?? null,
  pushedAt: (r.pushed_at as string | null) ?? null,
});

export interface MemoryReview {
  id: string;
  scope: string;
  createdAt: string;
  changes: { kind: 'merge' | 'rewrite' | 'expire' | 'conflict' | 'promote'; ids: string[]; text?: string; type?: string; reason?: string; question?: string; status: 'pending' | 'accepted' | 'rejected' }[];
  applied: { expired?: string[]; merged?: string[][] };
  status: 'pending' | 'done';
}
const toReview = (r: Row): MemoryReview => ({
  id: r.id as string,
  scope: r.scope as string,
  createdAt: r.created_at as string,
  changes: JSON.parse(r.changes as string) as MemoryReview['changes'],
  applied: JSON.parse(r.applied as string) as MemoryReview['applied'],
  status: r.status as MemoryReview['status'],
});
const toMemoryItem = (r: Row): MemoryItem => ({
  id: r.id as string,
  scope: r.scope as string,
  type: r.type as MemoryItem['type'],
  text: r.text as string,
  about: r.about as string,
  importance: r.importance as MemoryItem['importance'],
  expiresAt: (r.expires_at as string | null) ?? null,
  source: r.source as MemoryItem['source'],
  sourceJob: (r.source_job as string | null) ?? null,
  sourceTask: (r.source_task as string | null) ?? null,
  trust: r.trust as MemoryItem['trust'],
  status: r.status as MemoryItem['status'],
  supersedes: (r.supersedes as string | null) ?? null,
  pinned: r.pinned === 1,
  editedByMe: r.edited_by_me === 1,
  inVault: r.in_vault === 1,
  noticed: r.noticed === 1,
  tags: r.tags ? (r.tags as string).split(' ').filter(Boolean) : [],
  hash: (r.hash as string | null) ?? '',
  vaultHash: (r.vault_hash as string | null) ?? '',
  createdAt: r.created_at as string,
  lastUsedAt: (r.last_used_at as string | null) ?? null,
  useCount: r.use_count as number,
});

export interface BrowserStep {
  id: string;
  taskId: string | null;
  jobId: string;
  agent: string;
  at: string;
  tool: string;
  site: string | null;
  target: string | null;
  result: string;
  shot: string | null;
}
