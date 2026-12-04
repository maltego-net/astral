import fs from 'node:fs';
import os from 'node:os';
import type { AgentEvent, EngineId } from '@kityz/core';

/** Что нужно движку для одного запуска (приходит из job.start). */
export interface EngineRequest {
  prompt: string;
  /** Инструкции роли; пустая строка — без них. */
  systemPrompt: string;
  maxTurns: number;
  model?: string | undefined;
  /** `read` — только чтение: без правок и shell (чат, scratch, роли readonly). По умолчанию `write`. */
  access?: 'write' | 'read' | undefined;
  /** Team MCP: команда запуска сервера и его окружение (адрес оркестратора, токен запуска). */
  mcp?: TeamMcp | undefined;
  /** Продолжить эту сессию CLI (`claude --resume`, `codex exec resume`); `prompt` — сообщение в неё. */
  resume?: string | undefined;
  /**
   * Песочница ОС для команд агента (только в изолированном исполнителе, Linux): запись — только в рабочую папку,
   * сеть — только к `network` (по умолчанию никуда), без чтения учёток CLI. У codex сеть закрыта всегда.
   */
  sandbox?: { network: readonly string[] } | undefined;
  /** Каталоги вне рабочей папки, которые агенту можно читать (вложения 4.6; запись там закрыта правами). */
  addDirs?: readonly string[] | undefined;
  /** Усилие рассуждения (claude `--effort`, codex `model_reasoning_effort`); нет — по умолчанию движка. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined;
  /** Веб-поиск движка без вопроса (codex `--search`; у claude веб решает политика оркестратора). */
  web?: boolean | undefined;
  /**
   * Навыки и плагины учётки, под которой работает движок. Только для отдельной учётки агентов (crew на сервере,
   * agent в WSL); под учёткой владельца — выключено, чтобы агент не подхватил его личные настройки.
   */
  extensions?: boolean | undefined;
  /** Режим одобрения сессии; нет — запуск агента, аргументы прежние. */
  mode?: 'ask' | 'edit' | 'plan' | undefined;
  /** Что закрыть движку в папке сессии: абсолютные пути, их вычисляет раннер. Есть только у сессии с папкой. */
  protect?: { denyRead: readonly string[]; denyWrite: readonly string[] } | undefined;
  /** Рабочая папка запуска: codex-сессия монтирует её в bwrap (runEngine передаёт её всегда). */
  cwd?: string | undefined;
  /** Запуск агента внутри bwrap (сервер, RUNNER_EXECUTOR=local). Сессия в него не смотрит: у неё своё правило по движку. */
  bwrap?: boolean | undefined;
}

/** Токены раннера на сервере (scripts/deploy/server-setup.sh); учётка раннера может его читать. */
const RUNNER_ENV = '/etc/kityz/runner.env';

/**
 * Монтирования bwrap: всё прочитанное уходит в облако движка, а установочный скрипт пакета выполняется без вопроса. Порядок важен: поздние перекрывают ранние.
 * `logins` — вход только того движка, что запущен: `[флаг, имя в домашней папке]`; остальная домашняя папка пуста.
 * Папка монтируется и только на чтение: домашняя папка пуста, а папка проекта и scratch могут лежать в ней.
 * Новое пространство PID обязательно: иначе /proc/<pid раннера>/root и environ открывают весь диск и токены мимо этих монтирований.
 */
export function bwrapArgs(r: EngineRequest, logins: ReadonlyArray<readonly [string, string]>): string[] {
  const home = os.homedir();
  const cwd = r.cwd!;
  return [
    '--unshare-pid',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', home,
    ...logins.flatMap(([flag, name]) => [flag, `${home}/${name}`, `${home}/${name}`]),
    '--ro-bind-try', `${home}/.gitconfig`, `${home}/.gitconfig`,
    // ~/.local/bin первым в PATH раннера: движок может стоять там
    '--ro-bind-try', `${home}/.local`, `${home}/.local`,
    // команды (npm, сборки) пишут временные файлы
    '--tmpfs', '/tmp',
    isReadOnly(r) ? '--ro-bind' : '--bind', cwd, cwd,
    // вложения агент читает отсюда, а локально они лежат в домашней папке
    ...(r.addDirs ?? []).flatMap((d) => ['--ro-bind', d, d]),
    ...(r.protect?.denyWrite ?? []).flatMap((p) => ['--ro-bind', p, p]),
    // цель /dev/null должна существовать: на корне только для чтения точку монтирования не создать
    ...[...(r.protect?.denyRead ?? []), ...(fs.existsSync(RUNNER_ENV) ? [RUNNER_ENV] : [])].flatMap((p) => ['--ro-bind', '/dev/null', p]),
    '--',
  ];
}

/** Запуск без правок и команд: роль только на чтение, режим plan или сессия без папки. */
export const isReadOnly = (r: EngineRequest) => r.access === 'read' || r.mode === 'plan' || (r.mode !== undefined && !r.protect);

export interface TeamMcp {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Сколько CLI ждёт ответа одного вызова MCP (ask_boss ждёт владельца до ~15 мин). */
export const MCP_TOOL_TIMEOUT_MS = 20 * 60_000;

/**
 * Вызов инструмента Team MCP → событие для ленты и кота: вопрос и одобрение — «ждёт тебя»,
 * сообщение владельцу — message. `null` — не наш инструмент.
 */
export function teamToolEvent(tool: string, args: Record<string, unknown>): AgentEvent | null {
  switch (tool) {
    case 'ask_boss':
      return { type: 'waiting_for_user', question: clip(str(args.question) ?? 'question', 500) };
    case 'request_approval':
      return { type: 'needs_approval', action: clip(str(args.action) ?? 'action', 500) };
    case 'send_message':
      return { type: 'message', text: clip(str(args.text) ?? '') };
    case 'create_task':
      return { type: 'running', command: clip(`create_task: ${str(args.title) ?? ''}`, 500) };
    case 'update_status':
      return { type: 'message', text: clip(`📌 ${str(args.text) ?? ''}`, 500) };
    case 'remember':
      return { type: 'running', command: clip(`remember: ${str(args.note) ?? ''}`, 500) };
    case 'update_task':
      return { type: 'running', command: clip(`update_task: ${str(args.status) ?? ''}${args.note ? ` — ${str(args.note)}` : ''}`, 500) };
    default:
      return null;
  }
}

/** Итог запуска по выводу CLI. */
export interface EngineOutcome {
  status: 'done' | 'failed' | 'cancelled' | 'limit';
  summary?: string;
  error?: string;
  sessionId?: string;
  /** Когда снова можно (для `limit`), ISO. */
  resetAt?: string;
  /** Последние строки stdout+stderr при failed/limit — сырьё для детектора лимитов. */
  rawTail?: string;
  exitCode?: number | null;
}

/**
 * Эвристика «упёрлись в лимит подписки» по тексту ошибки/хвосту вывода.
 * ponytail: фразы угаданы, настоящих сообщений о лимите ещё не видели; уточнять по таблице engine_raw.
 */
export function detectLimit(text: string, now = Date.now()): { resetAt?: string } | null {
  if (!/usage limit|rate limit|limit reached|resets? at|try again (?:in|at)|quota/i.test(text)) return null;
  const iso = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})/.exec(text)?.[0];
  if (iso && !Number.isNaN(Date.parse(iso))) return { resetAt: new Date(iso).toISOString() };
  const epoch = /(?:\||resets_?at"?\s*[:=]\s*)(\d{10})\b/i.exec(text)?.[1];
  if (epoch) return { resetAt: new Date(+epoch * 1000).toISOString() };
  const secs = /resets_in_seconds"?\s*[:=]\s*(\d+)/i.exec(text)?.[1];
  if (secs) return { resetAt: new Date(now + +secs * 1000).toISOString() };
  const d = /try again in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?)?/i.exec(text);
  if (d && (d[1] || d[2] || d[3])) return { resetAt: new Date(now + ((+(d[1] ?? 0) * 24 + +(d[2] ?? 0)) * 60 + +(d[3] ?? 0)) * 60_000).toISOString() };
  return {};
}

/** Разбор потока одного запуска: строка JSON → события; в конце — итог. */
export interface EngineParser {
  line(msg: unknown): AgentEvent[];
  /** Сколько «ходов» (вызовов инструментов) уже сделано — для движков без своего лимита. */
  readonly turns: number;
  outcome(exitCode: number | null): EngineOutcome;
}

export interface EngineSpec {
  id: EngineId;
  /** Имя исполняемого файла в PATH. */
  bin: string;
  /** Чем запускать вместо `bin`, когда запуск обёрнут: `args` тогда уже содержат обёртку и сам движок. */
  launcher?(r: EngineRequest): string | undefined;
  args(r: EngineRequest, platform?: NodeJS.Platform): string[];
  parser(cwd: string): EngineParser;
  /** Движок сам соблюдает maxTurns (claude) или раннер должен остановить его сам (codex). */
  enforcesMaxTurns: boolean;
}

/** Обрезка длинных строк: кадр раннера не больше 1 МБ, а UI длинное всё равно не покажет. */
export const clip = (s: string, max = 4_000) => (s.length > max ? `${s.slice(0, max)}… [+${s.length - max} chars]` : s);

/** Путь относительно рабочей папки, если он внутри неё; работает с `\` и `/` на любой ОС (фикстуры с Windows читаются и на Linux). */
export function rel(p: string, cwd: string): string {
  if (!p.startsWith(cwd)) return p;
  const rest = p.slice(cwd.length);
  return /^[\\/]/.test(rest) ? rest.slice(1) || '.' : p;
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** Событие с необязательным полем: без ключа, если значения нет (exactOptionalPropertyTypes). */
/** 6.5: событие usage из чисел, которые отдал движок; нет ни одного ненулевого — null (нет данных — нет события). */
export function usageEvent(u: { input?: unknown; output?: unknown; cacheRead?: unknown; costUsd?: unknown }): AgentEvent | null {
  const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
  const e = { input: int(u.input), output: int(u.output), cacheRead: int(u.cacheRead), costUsd: typeof u.costUsd === 'number' && Number.isFinite(u.costUsd) && u.costUsd >= 0 ? u.costUsd : undefined };
  if (!Object.values(e).some((v) => v)) return null;
  return { type: 'usage', ...Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) };
}

export function withField<T extends AgentEvent['type']>(type: T, key: string, value: string | undefined): AgentEvent {
  return (value === undefined ? { type } : { type, [key]: clip(value, 500) }) as AgentEvent;
}
