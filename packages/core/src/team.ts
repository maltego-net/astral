import { z } from 'zod';
import { Due, ListName, LocalDate, LocalTime, TaskRepeat, TodoReminderIn } from './todo.ts';
import { AGENT_IDS, Assignee } from './ids.ts';
import { TaskPriority, TaskStatus } from './task.ts';
import { DeadlineRoll, DeadlineRule } from './deadline.ts';
import { BrowserRef, SiteId } from './browser.ts';
import { MemoryAbout, MemoryId, MemoryTrust, MemoryType } from './memory.ts';

export const Severity = z.enum(['critical', 'high', 'medium', 'low', 'info']);
export type Severity = z.infer<typeof Severity>;

/** Находка аудита (submit_findings): серьёзность, где, доказательство, что сделать. */
export const Finding = z.strictObject({
  severity: Severity,
  title: z.string().trim().min(1).max(200),
  file: z.string().trim().min(1).max(500).optional(),
  line: z.number().int().positive().optional(),
  evidence: z.string().trim().min(1).max(4_000),
  recommendation: z.string().trim().min(1).max(2_000),
});
export type Finding = z.infer<typeof Finding>;

/**
 * Инструменты Team MCP (раздел 7). Одни и те же схемы проверяют аргументы
 * в MCP-сервере агента и в оркестраторе (/api/mcp/*).
 */
export const TeamTools = {
  send_message: z.strictObject({
    /** `me` — владельцу (тред агента + пуш), `team` — общий канал, id агента — в его входящие (не будит его). */
    to: z.enum(['me', 'team', ...AGENT_IDS]),
    text: z.string().trim().min(1).max(4_000),
  }),
  create_task: z.strictObject({
    assignee: Assignee,
    title: z.string().trim().min(1).max(200),
    details: z.string().max(4_000).optional(),
    priority: TaskPriority.optional(),
    /** Родитель: текущая задача (по умолчанию) или её подзадача. */
    parent: z.string().min(1).max(64).optional(),
    /** Репозиторий: имя папки (my-app) или полный путь; по умолчанию — от родителя или текущей задачи. */
    repo: z.string().trim().min(1).max(400).optional(),
    /** Только в плане эпика: id задач этого эпика, которые должны быть готовы раньше. */
    depends_on: z.array(z.string().min(1).max(64)).max(10).optional(),
    /** Только для assignee "me" (5.2): срок в USER_TZ, повтор RRULE, список, напоминания — как в REST /todos. */
    due: Due.optional(),
    repeat: TaskRepeat.optional(),
    list: ListName.optional(),
    reminders: z.array(TodoReminderIn).max(3).optional(),
  }),
  read_inbox: z.strictObject({
    limit: z.number().int().min(1).max(50).optional(),
  }),
  update_task: z.strictObject({
    task_id: z.string().min(1).max(64),
    /** `done` ставит только владелец; для `blocked` нужна `note` (проверяет оркестратор). Для todo владельца — не меняется. */
    status: z.enum(['in_progress', 'blocked', 'review']).optional(),
    note: z.string().trim().min(1).max(2_000).optional(),
    /** Перенос срока todo владельца (только того, что агент поставил сам, 5.2). */
    due: Due.optional(),
    /** Новое название todo владельца: свои — любой агент, чужие — только Life. */
    title: z.string().trim().min(1).max(200).optional(),
  }),
  /** Доска (только Lead): задачи агентов, без todo владельца и чатов. */
  list_tasks: z.strictObject({
    status: TaskStatus.optional(),
    assignee: z.string().min(1).max(32).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  /** Управление доской (только Lead): запуск, отмена, возврат в бэклог, правка. */
  manage_task: z.strictObject({
    task_id: z.string().min(1).max(64),
    action: z.enum(['run', 'cancel', 'backlog', 'edit']),
    /** edit: задачи, после которых эта начинается — её ветка стартует от их ветки. */
    after: z.array(z.string().min(1).max(64)).max(10).optional(),
    repo: z.string().trim().min(1).max(400).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    details: z.string().max(100_000).optional(),
    priority: TaskPriority.optional(),
  }),
  list_my_todos: z.strictObject({
    range: z.enum(['today', 'overdue', 'week', 'all']),
  }),
  /** Бриф дня (5.5): тот же урезанный дайджест, что видит модель для вступления. */
  get_brief: z.strictObject({ date: LocalDate.optional() }),
  /** Календарь владельца (5.3): окно ≤ 31 дня, без описаний и ссылок, видимость по источнику. */
  calendar_range: z.strictObject({ from: LocalDate, to: LocalDate }),
  calendar_free: z.strictObject({
    date: LocalDate,
    min_minutes: z.number().int().min(15).max(720).optional(),
    /** Внутри рабочих часов владельца по умолчанию. */
    from: LocalTime.optional(),
    to: LocalTime.optional(),
  }),
  /** Событие в календаре владельца (только life): чип «from Sweden»; менять и удалять — только свои. */
  create_event: z.strictObject({
    title: z.string().trim().min(1).max(200),
    start: Due,
    end: Due.optional(),
    repeat: TaskRepeat.optional(),
    location: z.string().trim().max(200).optional(),
    reminders: z.array(z.number().int().min(0).max(43_200)).max(3).optional(),
  }),
  update_event: z.strictObject({
    event_id: z.string().min(1).max(64),
    title: z.string().trim().min(1).max(200).optional(),
    start: Due.optional(),
    end: Due.optional(),
    location: z.string().trim().max(200).optional(),
  }),
  delete_event: z.strictObject({ event_id: z.string().min(1).max(64) }),
  /** Vault владельца (5.1): только через эти инструменты, права — блок `vault:` персоны. */
  vault_list: z.strictObject({ dir: z.string().max(240).optional() }),
  vault_read: z.strictObject({ path: z.string().min(1).max(240), pages: z.string().regex(/^\d{1,4}(-\d{1,4})?$/, 'pages like "3" or "2-5"').optional() }),
  vault_search: z.strictObject({ query: z.string().trim().min(1).max(200), limit: z.number().int().min(1).max(20).optional() }),
  vault_write: z.strictObject({ path: z.string().min(1).max(240), content: z.string().max(512 * 1024), ifHash: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
  vault_append: z.strictObject({ log: z.string().min(1).max(60), what: z.string().trim().min(1).max(80), details: z.string().trim().max(300) }),
  vault_propose: z.strictObject({
    path: z.string().min(1).max(240),
    content: z.string().max(512 * 1024),
    reason: z.string().trim().min(1).max(500),
    /** hash файла, от которого правка; нет — новый файл. */
    baseHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  /** Память Dura Mater: права и зоны те же, что у vault, проверяет оркестратор; токен у него же. */
  dura_search: z.strictObject({ query: z.string().trim().min(1).max(200), limit: z.number().int().min(1).max(20).optional() }),
  dura_get: z.strictObject({ id: z.string().min(1).max(64) }),
  /** Документ на разбор (5.6): текст с маскировкой номеров и страницами; у скана — путь к файлу. */
  get_document: z.strictObject({ id: z.string().min(1).max(64), pages: z.string().regex(/^\d+(-\d+)?$/, 'pages like "3" or "2-5"').optional() }),
  /** Срок из документа (5.6): якорь и правило — дату считает система; только предложение, задачей станет после моего Accept. */
  propose_deadline: z.strictObject({
    documentId: z.string().min(1).max(64),
    title: z.string().trim().min(1).max(200),
    kind: z.enum(['appeal', 'notice', 'payment', 'contract_end', 'renewal', 'response', 'other']),
    anchor: z.strictObject({ date: LocalDate, what: z.string().trim().min(1).max(200) }),
    rule: DeadlineRule,
    rollIfNonWorkingDay: DeadlineRoll,
    daveDate: LocalDate,
    quote: z.string().trim().min(1).max(1_000),
    page: z.number().int().min(1).max(10_000),
    confidence: z.enum(['low', 'medium', 'high']),
    note: z.string().trim().max(1_000).optional(),
    /** Заметка разбора в Home & Admin/Legal/ — система ведёт в ней раздел ## Deadlines. */
    notePath: z.string().min(1).max(240).optional(),
  }),
  /** Траты из чека, счёта или переписки (5.7): черновики — в учёт попадают после моего Accept. */
  propose_money_entries: z.strictObject({
    documentId: z.string().min(1).max(64).optional(),
    entries: z
      .array(
        z.strictObject({
          date: LocalDate,
          /** В евро: 23.4 или "23,40"; возврат — отрицательное число. */
          amount: z.union([z.number(), z.string().max(20)]),
          currency: z.string().regex(/^[A-Z]{3}$/).optional(),
          /** Для другой валюты — сумма в евро (по курсу банка/чека). */
          amountEur: z.union([z.number(), z.string().max(20)]).optional(),
          merchant: z.string().trim().min(1).max(120),
          category: z.string().trim().min(1).max(40),
          tag: z.string().trim().max(20).optional(),
          payment: z.enum(['card', 'cash', 'transfer', 'unknown']).optional(),
          note: z.string().trim().max(500).optional(),
          /** Позиции чека — только если запись разделена; сумма позиций проверяется против итога. */
          items: z.array(z.strictObject({ label: z.string().trim().max(120), amount: z.union([z.number(), z.string().max(20)]) })).max(60).optional(),
          receiptTotal: z.union([z.number(), z.string().max(20)]).optional(),
        }),
      )
      .min(1)
      .max(50),
  }),
  /** Итоги недели и месяца по категориям (5.7), без отдельных записей. */
  money_summary: z.strictObject({ date: LocalDate.optional() }),
  learn_recent: z.strictObject({ deck: z.string().trim().min(1).max(80).optional(), days: z.number().int().min(1).max(90).optional() }),
  /** Цифры дашборда Activity (6.5), только чтение: Bob — деньги, остальным — без денег. */
  activity_summary: z.strictObject({ period: z.enum(['today', '7d', '30d']).optional() }),
  update_status: z.strictObject({
    state: z.enum(['thinking', 'reading', 'editing', 'testing', 'writing', 'waiting']),
    text: z.string().trim().min(1).max(200),
  }),
  write_handoff: z.strictObject({
    content: z.string().trim().min(1).max(16 * 1024),
  }),
  remember: z.strictObject({
    note: z.string().trim().min(1).max(2_000),
    tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
    // 6.4: старый вызов {note, tags} — fact, важность 2
    type: MemoryType.optional(),
    about: MemoryAbout.optional(),
    importance: z.number().int().min(1).max(3).optional(),
    expires_in_days: z.number().int().min(1).max(3_650).optional(),
    supersedes: MemoryId.optional(),
    scope: z.enum(['own', 'team']).optional(),
    trust: MemoryTrust.optional(),
  }),
  recall: z.strictObject({
    query: z.string().trim().min(1).max(200),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  ask_boss: z.strictObject({
    question: z.string().trim().min(1).max(2_000),
    options: z.array(z.string().trim().min(1).max(100)).min(2).max(6).optional(),
  }),
  request_approval: z.strictObject({
    action: z.string().trim().min(1).max(200),
    details: z.string().trim().min(1).max(4_000),
    /** Действие класса A, которое после APPROVED выполняет система, а не агент. */
    execute: z.enum(['push_branch']).optional(),
    /** Закоммитить вложение владельца в репо (id из блока Attachments) — gray-одобрение commit_attachment (4.6). */
    attachment: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  }),
  submit_findings: z.strictObject({
    summary: z.string().trim().min(1).max(4_000),
    findings: z.array(Finding).max(100),
  }),
  // робот-браузер (6.2): только через эти инструменты; JS, cookies, файлы и произвольные URL недоступны
  browser_open: z.strictObject({ site: SiteId, path: z.string().max(500).regex(/^\/(?!\/)/, 'path starts with / and stays on the site').optional() }),
  browser_snapshot: z.strictObject({ part: z.number().int().min(1).max(20).optional() }),
  browser_click: z.strictObject({ ref: BrowserRef }),
  browser_type: z.strictObject({ ref: BrowserRef, text: z.string().min(1).max(4_000) }),
  browser_press: z.strictObject({ key: z.enum(['Enter', 'Tab', 'Shift+Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown']) }),
  browser_select: z.strictObject({ ref: BrowserRef, value: z.string().min(1).max(200) }),
  browser_scroll: z.strictObject({ dir: z.enum(['up', 'down']), ref: BrowserRef.optional() }),
  browser_wait: z.strictObject({ text: z.string().trim().min(1).max(200).optional(), ms: z.number().int().min(100).max(10_000).optional() }),
  browser_back: z.strictObject({}),
  browser_commit: z
    .strictObject({ ref: BrowserRef.optional(), key: z.literal('Enter').optional(), intent: z.string().trim().min(3).max(300) })
    .refine((a) => !!a.ref !== !!a.key, 'pass ref (a button) or key "Enter" (in the focused field), not both'),
  browser_screenshot: z.strictObject({}),
  browser_download: z.strictObject({ ref: BrowserRef }),
  browser_upload: z.strictObject({ ref: BrowserRef, attachmentId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }),
  browser_needs_owner: z.strictObject({ reason: z.string().trim().min(3).max(500) }),
} as const;
export type TeamToolName = keyof typeof TeamTools;
export const TEAM_TOOL_NAMES = Object.keys(TeamTools) as TeamToolName[];
export const TeamToolName = z.enum(TEAM_TOOL_NAMES as [TeamToolName, ...TeamToolName[]]);

/**
 * Права агента на инструменты команды (`tools:` в persona.yaml). Проверяет оркестратор по токену запуска;
 * MCP-сервер лишь прячет неразрешённое от движка.
 */
export const ToolsPolicy = z.strictObject({
  allow: z.array(TeamToolName),
  /** Кому агент может ставить задачи: self — себе (подзадачи), me — мне, lead — Felix, any — кому угодно. */
  create_task_for: z.array(z.enum(['self', 'me', 'lead', 'any'])),
  /** Кому писать: me — мой чат с агентом, team — общий канал, id агента, any — всем. */
  send_to: z.array(z.enum(['me', 'team', 'any', ...AGENT_IDS])),
  /** Чью память видит recall: own — свою, all — всех (писать — только в свою). */
  recall_scope: z.enum(['own', 'all']).default('own'),
  /** Действия класса A, которые агент может просить через request_approval(execute). */
  execute: z.array(z.enum(['push_branch'])).default([]),
});
export type ToolsPolicy = z.infer<typeof ToolsPolicy>;

// submit_findings — только аудит (sec); на 3.7 его получат запуски ревью. Календарь (5.3) — только Felix (чтение) и Sweden.
const CALENDAR_READ: TeamToolName[] = ['calendar_range', 'calendar_free'];
const CALENDAR_WRITE: TeamToolName[] = ['create_event', 'update_event', 'delete_event'];
const LEGAL: TeamToolName[] = ['get_document', 'propose_deadline'];
const MONEY: TeamToolName[] = ['propose_money_entries', 'money_summary'];
/** Learn: только Tutor. */
const LEARN: TeamToolName[] = ['learn_recent'];
/** 6.5: дашборд — Felix, Sweden и Bob (у Bob — только деньги). */
const ACTIVITY: TeamToolName[] = ['activity_summary'];
/** Доска целиком — только Lead: он ею управляет. */
const BOARD: TeamToolName[] = ['list_tasks', 'manage_task'];
/** Робот-браузер (6.2): только тем, у кого в persona.yaml есть блок browser и инструменты в tools.allow. */
export const BROWSER_TOOLS = TEAM_TOOL_NAMES.filter((t) => t.startsWith('browser_'));
const ALL_TOOLS = TEAM_TOOL_NAMES.filter((t) => t !== 'submit_findings' && t !== 'get_brief' && !CALENDAR_READ.includes(t) && !CALENDAR_WRITE.includes(t) && !LEGAL.includes(t) && !MONEY.includes(t) && !LEARN.includes(t) && !BROWSER_TOOLS.includes(t) && !ACTIVITY.includes(t) && !BOARD.includes(t));
const NO_HANDOFF = ALL_TOOLS.filter((t) => t !== 'write_handoff');

/** Права по ролям (раздел 7). Если в persona.yaml нет блока `tools:`, действуют эти. */
export const ROLE_TOOLS: Record<(typeof AGENT_IDS)[number], ToolsPolicy> = {
  lead: { allow: [...ALL_TOOLS, ...CALENDAR_READ, ...ACTIVITY, ...BOARD], create_task_for: ['any'], send_to: ['any'], recall_scope: 'all', execute: [] },
  dev: { allow: ALL_TOOLS, create_task_for: ['self'], send_to: ['lead', 'team', 'me'], recall_scope: 'own', execute: ['push_branch'] },
  design: { allow: ALL_TOOLS, create_task_for: ['self'], send_to: ['lead', 'team', 'me'], recall_scope: 'own', execute: ['push_branch'] },
  sec: { allow: [...ALL_TOOLS, 'submit_findings'], create_task_for: ['lead', 'me'], send_to: ['lead', 'team', 'me'], recall_scope: 'own', execute: [] },
  life: { allow: [...NO_HANDOFF, ...CALENDAR_READ, ...CALENDAR_WRITE, 'get_brief', ...ACTIVITY], create_task_for: ['me'], send_to: ['lead', 'tutor', 'me'], recall_scope: 'own', execute: [] },
  legal: { allow: [...NO_HANDOFF, 'calendar_range', ...LEGAL], create_task_for: [], send_to: ['me'], recall_scope: 'own', execute: [] },
  acc: { allow: [...NO_HANDOFF, ...LEGAL, ...MONEY, ...ACTIVITY], create_task_for: [], send_to: ['me'], recall_scope: 'own', execute: [] },
  tutor: { allow: [...NO_HANDOFF, ...LEARN], create_task_for: ['me'], send_to: ['life', 'me'], recall_scope: 'own', execute: [] },
};

/**
 * Запрос разрешения от CLI движка (claude --permission-prompt-tool): что агент хочет сделать.
 * Формат диктует CLI (проверено на 2.1.285): {tool_name, input, tool_use_id}. Рабочую папку добавляет MCP-сервер, не модель.
 */
export const PermissionPrompt = z.object({
  tool_name: z.string().min(1).max(200),
  input: z.record(z.string(), z.unknown()),
  tool_use_id: z.string().max(200).optional(),
});
export type PermissionPrompt = z.infer<typeof PermissionPrompt>;

/** question — ask_boss, approval — request_approval, permission — разрешение на действие движка (approval_prompt). */
/** plan — одобрение плана эпика (подзадачи proposed → backlog с auto_run). */
export const ApprovalKind = z.enum(['question', 'approval', 'permission', 'plan']);
export const ApprovalStatus = z.enum(['pending', 'answered', 'approved', 'denied', 'expired', 'cancelled']);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const Approval = z.strictObject({
  id: z.string(),
  jobId: z.string(),
  agent: z.string(),
  kind: ApprovalKind,
  /** Вопрос или действие. */
  text: z.string(),
  details: z.string().nullable(),
  options: z.array(z.string()).nullable(),
  /** Что система выполнит после одобрения (`push_branch` — пуш ветки запуска). */
  execute: z.enum(['push_branch']).nullable(),
  taskId: z.string().nullable(),
  /** A — выполняет только система; gray — серая зона. null у вопросов. */
  cls: z.enum(['A', 'gray']).nullable(),
  category: z.string().nullable(),
  /** Зачем — словами агента. */
  reason: z.string().nullable(),
  /** На что выдано одобрение: once — ровно это действие, task — категория до конца задачи. */
  scope: z.enum(['once', 'task']).nullable(),
  status: ApprovalStatus,
  answer: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  answeredAt: z.string().nullable(),
  /** Ответа не дождались, запуск отпущен (парковка); ответ продолжит задачу. */
  parkedAt: z.string().nullable(),
  /** sha256 канонического {category, summary, details}: решение принимается только для того, что я видел (4.6). */
  detailsHash: z.string(),
  /** Что система сделала после одобрения (финальное действие робот-браузера, 6.2): это видит агент. */
  outcome: z.string().nullable(),
});
export type Approval = z.infer<typeof Approval>;

/** Ответ владельца: на вопрос — текст (или один из вариантов), на одобрение — решение и, по желанию, комментарий. */
export const ApprovalAnswer = z.strictObject({
  decision: z.enum(['approve', 'deny']).optional(),
  answer: z.string().trim().min(1).max(2_000).optional(),
  /** Только для разрешений: once (по умолчанию) или task. */
  scope: z.enum(['once', 'task']).optional(),
  /** Только для плана: задачи, снятые галочкой (не запускаются, отменяются). */
  exclude: z.array(z.string().min(1).max(64)).max(50).optional(),
  /** detailsHash карточки, которую я видел: подмена между показом и кликом → 409; у класса A обязателен (4.6). */
  expectHash: z.string().max(128).optional(),
});
export type ApprovalAnswer = z.infer<typeof ApprovalAnswer>;
