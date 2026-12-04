import { z } from 'zod';
import { EngineId, EntityId, MachineId } from './ids.ts';
import { AgentEvent } from './events.ts';
import { ATTACH } from './attachments.ts';

/** Имя вложения после sanitizeFilename: буквы, цифры и ` _ . - ( )`, без ведущей точки (то же проверяет kityz-recv). */
export const AttachmentName = z.string().regex(/^[\p{L}\p{N}\p{M}_.\- ()]{1,100}$/u).refine((n) => !n.startsWith('.'), 'no dotfiles');
/** Вложение в job.start и attachment.deliver — только метаданные; байты раннер скачивает сам по id (шаг 4.6). */
export const AttachmentMeta = z.strictObject({
  id: EntityId,
  name: AttachmentName,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** sha1 git-блоба: guard импорта узнаёт точную копию вложения в коммитах агента. */
  gitBlob: z.string().regex(/^[0-9a-f]{40}$/),
  size: z.number().int().positive().max(ATTACH.streamCap),
  mime: z.string().min(1).max(120),
  /** Я разрешил коммитить этот файл (одобрение commit_attachment). */
  commitAllowed: z.boolean(),
});
export type AttachmentMeta = z.infer<typeof AttachmentMeta>;

/**
 * Протокол «оркестратор ↔ раннер» поверх WebSocket (JSON, одно сообщение = один кадр).
 * Раннер сам подключается к оркестратору; на машине с раннером порты не открываются.
 * Все входящие сообщения проверяются этими схемами — раннер исполняет команды,
 * поэтому лишние поля и неизвестные типы отбрасываются.
 */
export const PROTOCOL_VERSION = 1 as const;

// ---- раннер → оркестратор ----

export const RunnerHello = z.strictObject({
  type: z.literal('hello'),
  protocol: z.literal(PROTOCOL_VERSION),
  machineId: MachineId,
  /** Человекочитаемое имя: «Домашний ПК». */
  name: z.string().min(1).max(64),
  platform: z.enum(['win32', 'linux', 'darwin']),
  /** Белый список корней, внутри которых раннер согласен работать. */
  roots: z.array(z.string().min(1)).min(1),
  /** Движки, которые установлены и залогинены на этой машине. */
  engines: z.array(EngineId).min(1),
  /**
   * Запуски, которые раннер выполняет прямо сейчас. Остальные `running`-запуски этой машины
   * оркестратор считает оборванными (раннер перезапускался) и помечает `failed`.
   */
  activeJobs: z.array(EntityId).max(100).optional(),
  /** Голос (6.1): на машине установлен whisper.cpp — модель и языки. */
  voice: z.strictObject({ model: z.string().min(1).max(40), languages: z.array(z.string().regex(/^[a-z]{2}$/)).max(10) }).optional(),
});

export const RunnerJobEvent = z.strictObject({
  type: z.literal('job.event'),
  jobId: EntityId,
  seq: z.number().int().nonnegative(),
  at: z.iso.datetime({ offset: true }),
  event: AgentEvent,
});

export const RunnerJobFinished = z.strictObject({
  type: z.literal('job.finished'),
  jobId: EntityId,
  status: z.enum(['done', 'failed', 'cancelled', 'limit']),
  summary: z.string().optional(),
  error: z.string().optional(),
  /** Сессия движка — пригодится для resume. */
  sessionId: z.string().optional(),
  /** Код выхода CLI движка. */
  exitCode: z.number().int().nullable().optional(),
  /** При failed/limit: последние строки stdout+stderr CLI — сырьё для детектора лимитов. */
  rawTail: z.string().max(64 * 1024).optional(),
  /** При limit: когда движок снова доступен (если CLI сказал или это эмуляция). */
  resetAt: z.iso.datetime({ offset: true }).optional(),
  /** Факты раннера о worktree в момент остановки (markdown): git status, коммиты, diff, события. */
  facts: z.string().max(128 * 1024).optional(),
  /** Checkpoint-коммит незакоммиченной работы при limit / failed / cancelled. */
  checkpoint: z.strictObject({ ok: z.boolean(), sha: z.string().optional(), error: z.string().max(4_000).optional() }).optional(),
  /** Бинарные файлы, которые ветка добавила (импорт): их видно в карточке push до пуша. */
  binaries: z.array(z.strictObject({ path: z.string().max(500), size: z.number().int().nonnegative() })).max(200).optional(),
});

/** Вложение доставлено исполнителю (лежит только на чтение вне рабочей копии) — путь, который видит агент. */
export const RunnerAttachmentDelivered = z.strictObject({ type: z.literal('attachment.delivered'), id: EntityId, jobId: EntityId, path: z.string().min(1).max(500) });
export const RunnerAttachmentFailed = z.strictObject({ type: z.literal('attachment.failed'), id: EntityId, jobId: EntityId, error: z.string().max(2_000) });

export const RunnerPong = z.strictObject({ type: z.literal('pong'), nonce: z.string() });
/** Итог распознавания (6.1): текст без таймстемпов; аудио раннер уже удалил. */
export const RunnerVoiceResult = z.strictObject({
  type: z.literal('voice.result'),
  requestId: EntityId,
  ok: z.boolean(),
  text: z.string().max(4_000).optional(),
  language: z.string().max(8).optional(),
  error: z.string().max(500).optional(),
});

/** Итог `branch.push`. */
export const RunnerBranchPushed = z.strictObject({
  type: z.literal('branch.pushed'),
  jobId: EntityId,
  ok: z.boolean(),
  branch: z.string(),
  error: z.string().max(4_000).optional(),
});

/** Итог `branch.integrate`; skipped — на origin нет `dev`, ничего не делали. */
export const RunnerBranchIntegrated = z.strictObject({
  type: z.literal('branch.integrated'),
  jobId: EntityId,
  ok: z.boolean(),
  branch: z.string(),
  skipped: z.boolean().optional(),
  sha: z.string().optional(),
  error: z.string().max(4_000).optional(),
});

/** Ответ на `branch.stat`: `git diff --stat` ветки задачи против текущей ветки репо. */
export const RunnerBranchStat = z.strictObject({
  type: z.literal('branch.stat'),
  requestId: z.string().min(1).max(64),
  ok: z.boolean(),
  stat: z.string().max(16_000).optional(),
  error: z.string().max(4_000).optional(),
});

/** Вершина ветки: полный SHA (SHA-1 или SHA-256). */
const FullSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

/** Ответ на `folder.stat`: карточка кнопки «Пуш» — что и куда уйдёт. */
export const RunnerFolderStat = z.strictObject({
  type: z.literal('folder.stat'),
  requestId: z.string().min(1).max(64),
  ok: z.boolean(),
  branch: z.string().max(255).optional(),
  sha: FullSha.optional(),
  /** `git ls-remote --get-url origin`; адреса нет — git вернёт само слово `origin`, и `folder.push` откажет. */
  remote: z.string().max(2_000).optional(),
  /** Коммитов сверх upstream; без upstream — все коммиты ветки. */
  commits: z.number().int().nonnegative().optional(),
  stat: z.string().max(16_000).optional(),
  error: z.string().max(4_000).optional(),
});

/** Итог `folder.push`. */
export const RunnerFolderPushed = z.strictObject({
  type: z.literal('folder.pushed'),
  requestId: z.string().min(1).max(64),
  ok: z.boolean(),
  error: z.string().max(4_000).optional(),
});

/** Итог `cleanup`: по одной строке на рабочую копию / ветку; bytes — сколько занимало (если известно). */
export const RunnerCleanupDone = z.strictObject({
  type: z.literal('cleanup.done'),
  requestId: z.string().min(1).max(64),
  results: z
    .array(z.strictObject({ kind: z.enum(['workspace', 'branch']), target: z.string().max(300), ok: z.boolean(), bytes: z.number().int().nonnegative().optional(), error: z.string().max(1_000).optional() }))
    .max(500),
});

/** Библиотека навыков машины (как в Hermes): что лежит у движков агентов — навыки, плагины, каталоги маркетплейсов. */
const Short = (n: number) => z.string().max(n);
export const SkillsCatalog = z.strictObject({
  skills: z.array(z.strictObject({ name: Short(120), description: Short(400), engine: EngineId, source: Short(160) })).max(2_000),
  plugins: z.array(z.strictObject({ id: Short(160), name: Short(120), marketplace: Short(120), version: Short(60), description: Short(400), enabled: z.boolean(), skills: z.array(Short(120)).max(500) })).max(500),
  marketplaces: z.array(z.strictObject({ name: Short(120), plugins: z.array(z.strictObject({ name: Short(120), description: Short(400), category: Short(60) })).max(2_000) })).max(50),
  /** Под кем работает раннер и где его claude — чтобы экран собрал готовую команду `sudo -u <user> -H <claude> plugin …`. */
  host: z.strictObject({ user: Short(64), claude: Short(400) }).optional(),
});
export type SkillsCatalog = z.infer<typeof SkillsCatalog>;
/** Ответ на `skills.scan`. */
export const RunnerSkills = z.strictObject({ type: z.literal('skills.list'), requestId: z.string().min(1).max(64), ok: z.boolean(), catalog: SkillsCatalog.optional(), error: z.string().max(4_000).optional() });

export const RunnerMessage = z.discriminatedUnion('type', [RunnerHello, RunnerJobEvent, RunnerJobFinished, RunnerPong, RunnerBranchPushed, RunnerBranchIntegrated, RunnerBranchStat, RunnerFolderStat, RunnerFolderPushed, RunnerCleanupDone, RunnerAttachmentDelivered, RunnerAttachmentFailed, RunnerVoiceResult, RunnerSkills]);
export type RunnerMessage = z.infer<typeof RunnerMessage>;

// ---- оркестратор → раннер ----

/** Ветка задачи. Только `kityz/…` из [a-z0-9-]: имя идёт в git и в путь, `..` и `/` внутри не пропускаем. */
export const TaskBranch = z.string().regex(/^kityz\/[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/, 'kityz/<letters, digits, _ and ->');

export const OrchestratorWelcome = z.strictObject({
  type: z.literal('welcome'),
  protocol: z.literal(PROTOCOL_VERSION),
});

export const OrchestratorJobStart = z
  .strictObject({
    type: z.literal('job.start'),
    jobId: EntityId,
    taskId: EntityId,
    engine: EngineId,
    /**
     * `worktree` — рабочая копия задачи на ветке `branch`, коммиты раннера; `ephemeral` — временный клон `repoPath`,
     * можно писать и запускать тесты, результат не коммитится и не импортируется; `readonly` — временный клон без записи;
     * `scratch` — пустая временная папка (чат, задачи без файлов). Временные удаляются после запуска.
     * `folder` — папка проекта `repoPath`: сессия правит её на месте, без worktree и коммитов раннера.
     */
    workdir: z.enum(['worktree', 'ephemeral', 'readonly', 'scratch', 'folder']).default('worktree'),
    /** `read` — движок без правок и команд (scratch всегда read). */
    access: z.enum(['write', 'read']).default('write'),
    /** Режим одобрения сессии; нет — запуск агента, аргументы движка прежние. */
    mode: z.enum(['ask', 'edit', 'plan']).optional(),
    /** Репозиторий задачи; раннер проверяет, что он внутри roots, и создаёт worktree. */
    repoPath: z.string().min(1).optional(),
    prompt: z.string().min(1),
    /** Заголовок задачи — тема коммита раннера (промпт продолжения начинается не с него). */
    title: z.string().max(200).optional(),
    /** Инструкции роли; передаются движку как system prompt, не файлом в репо. */
    systemPrompt: z.string().max(32 * 1024),
    model: z.string().optional(),
    maxTurns: z.number().int().positive(),
    /** Веб-поиск движка без вопроса (у codex — `--search`); нет — без него (агенту с needs_approval: network, служебные запуски). */
    web: z.boolean().optional(),
    /** Усилие рассуждения (выбор в чате); нет — по умолчанию движка. */
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    /**
     * Токен этого запуска для Team MCP: с ним MCP-сервер агента ходит в /api/mcp/*.
     * Действует только до job.finished и только для инструментов команды.
     */
    mcpToken: z.string().min(32).max(128).optional(),
    /** Ветка задачи (`kityz/<id>-<slug>`); worktree `<worktreesDir>/<taskId>` общий для всех запусков задачи. */
    branch: TaskBranch.optional(),
    /** Новая ветка задачи начинается от этой (ветка зависимости в эпике), а не от текущей ветки репо. */
    baseBranch: TaskBranch.optional(),
    /** Собранный handoff: раннер кладёт его в `.kityz/HANDOFF.md` (вне git). */
    handoff: z.string().max(64 * 1024).optional(),
    /** Продолжение на том же движке: сначала resume этой сессии с `resumePrompt`, не вышло — новая сессия с `prompt`. */
    resume: z.strictObject({ sessionId: z.string().min(1).max(200), prompt: z.string().min(1) }).optional(),
    /** Продолжение на другом движке: раннер первым событием шлёт engine_switched. */
    switched: z.strictObject({ from: EngineId, to: EngineId, reason: z.string().max(200) }).optional(),
    /** Домены, куда песочница Claude пускает команды агента (грант «сеть для npm»); по умолчанию — никуда. */
    network: z.array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/)).max(20).optional(),
    /** Файлы, которые я дал агенту: раннер скачивает их по id и кладёт только на чтение вне рабочей копии (шаг 4.6). */
    attachments: z.array(AttachmentMeta).max(200).optional(),
  })
  .superRefine((m, ctx) => {
    if (m.workdir !== 'scratch' && !m.repoPath) ctx.addIssue({ code: 'custom', path: ['repoPath'], message: `repoPath is required for workdir=${m.workdir}` });
    if (m.workdir === 'readonly' && m.access !== 'read') ctx.addIssue({ code: 'custom', path: ['access'], message: 'workdir=readonly is always access=read' });
    if (m.workdir === 'worktree' && !m.branch) ctx.addIssue({ code: 'custom', path: ['branch'], message: 'branch is required for workdir=worktree' });
  });

export const OrchestratorJobCancel = z.strictObject({ type: z.literal('job.cancel'), jobId: EntityId });

export const OrchestratorPing = z.strictObject({ type: z.literal('ping'), nonce: z.string() });

/**
 * Одобренный владельцем пуш ветки `kityz/<jobId>` в `origin` репозитория `repoPath`.
 * Имя ветки раннер строит сам из jobId; без force.
 */
export const OrchestratorBranchPush = z.strictObject({ type: z.literal('branch.push'), jobId: EntityId, repoPath: z.string().min(1), branch: TaskBranch });

/** Готовая ветка задачи → `dev` на origin из чистого клона, без force; раннер трогает только `dev`. */
export const OrchestratorBranchIntegrate = z.strictObject({ type: z.literal('branch.integrate'), jobId: EntityId, repoPath: z.string().min(1), branch: TaskBranch });

/** Посчитать `git diff --stat` ветки задачи (экран задачи); только чтение. */
export const OrchestratorBranchStat = z.strictObject({ type: z.literal('branch.stat'), requestId: z.string().min(1).max(64), repoPath: z.string().min(1), branch: TaskBranch });

/** Собрать карточку кнопки «Пуш» для папки сессии; только чтение. */
export const OrchestratorFolderStat = z.strictObject({ type: z.literal('folder.stat'), requestId: z.string().min(1).max(64), repoPath: z.string().min(1) });

/** Подтверждённый владельцем пуш папки: ровно `sha` с карточки в ветку `branch` по адресу с карточки, без force. */
export const OrchestratorFolderPush = z.strictObject({
  type: z.literal('folder.push'),
  requestId: z.string().min(1).max(64),
  repoPath: z.string().min(1),
  branch: z.string().min(1).max(255),
  sha: FullSha,
  remote: z.string().min(1).max(2_000),
});

/** Прочитать библиотеку навыков машины (экран System → Skills); только чтение. */
export const OrchestratorSkillsScan = z.strictObject({ type: z.literal('skills.scan'), requestId: z.string().min(1).max(64) });

/**
 * Уборка (janitor): рабочие копии задач по taskId (раннер сам строит путь) и ветки kityz/… в репо владельца —
 * только если ветка не выгружена и указывает на `sha` (не изменена после агента). dryRun — только посчитать.
 */
export const OrchestratorCleanup = z.strictObject({
  type: z.literal('cleanup'),
  requestId: z.string().min(1).max(64),
  dryRun: z.boolean(),
  workspaces: z.array(EntityId).max(200),
  branches: z.array(z.strictObject({ repoPath: z.string().min(1), branch: TaskBranch, sha: z.string().regex(/^[0-9a-f]{7,40}$/) })).max(200),
});

/** Новое вложение в уже идущий запуск (Send в активную задачу): раннер доставляет его сразу. */
export const OrchestratorAttachmentDeliver = z.strictObject({ type: z.literal('attachment.deliver'), jobId: EntityId, taskId: EntityId, attachment: AttachmentMeta });

/** Распознать запись (6.1): WAV раннер забирает сам по одноразовой ссылке `/runner/voice/:requestId` (TTL 60 с). */
export const OrchestratorVoiceTranscribe = z.strictObject({
  type: z.literal('voice.transcribe'),
  requestId: EntityId,
  /** auto или ru / de / en. */
  language: z.string().regex(/^(auto|[a-z]{2})$/),
  /** Глоссарий для whisper: имена агентов, списки, частые магазины. */
  prompt: z.string().max(600),
});

export const OrchestratorMessage = z.discriminatedUnion('type', [
  OrchestratorVoiceTranscribe,
  OrchestratorAttachmentDeliver,
  OrchestratorCleanup,
  OrchestratorWelcome,
  OrchestratorJobStart,
  OrchestratorJobCancel,
  OrchestratorPing,
  OrchestratorBranchPush,
  OrchestratorBranchIntegrate,
  OrchestratorBranchStat,
  OrchestratorFolderStat,
  OrchestratorFolderPush,
  OrchestratorSkillsScan,
]);
export type OrchestratorMessage = z.infer<typeof OrchestratorMessage>;

/**
 * Коды закрытия WebSocket, которыми оркестратор объясняет раннеру отключение.
 * Неверный токен сюда не входит: такое соединение отклоняется ещё на рукопожатии (HTTP 401).
 */
export const RunnerCloseCode = {
  /** Нет `hello` за отведённое время. */
  helloTimeout: 4001,
  /** Первым пришёл не `hello` или слишком много невалидных кадров подряд. */
  protocolError: 4002,
  /** `machineId` в `hello` не совпадает с машиной токена. */
  machineMismatch: 4003,
  /** Та же машина подключилась заново; старое соединение закрыто. */
  replaced: 4004,
  /** Не ответил на `ping`. */
  pingTimeout: 4005,
} as const;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function parseWith<T>(schema: z.ZodType<T>, raw: string): ParseResult<T> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
  const r = schema.safeParse(json);
  return r.success ? { ok: true, value: r.data } : { ok: false, error: z.prettifyError(r.error) };
}

/** Разбор кадра от раннера (на стороне оркестратора). */
export const parseRunnerMessage = (raw: string) => parseWith(RunnerMessage, raw);

/** Разбор кадра от оркестратора (на стороне раннера). */
export const parseOrchestratorMessage = (raw: string) => parseWith(OrchestratorMessage, raw);
