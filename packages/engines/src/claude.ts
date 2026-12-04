// Claude Code: `claude -p --output-format stream-json --verbose`, промпт через stdin.
// Формат потока записан в test/fixtures/claude-*.jsonl (npm run record-fixtures).
import type { AgentEvent } from '@kityz/core';
import { bwrapArgs, clip, isObj, isReadOnly, rel, str, teamToolEvent, usageEvent, withField, type EngineOutcome, type EngineParser, type EngineRequest, type EngineSpec } from './common.ts';

/**
 * Встроенные инструменты агента. Явный список, а не «все»: по умолчанию Claude Code даёт ещё
 * RemoteTrigger, PushNotification, CronCreate, SendMessage — они действуют от имени владельца
 * за пределами worktree. Список под роль (readonly для Barsik и т.п.) — на шаге 2.5.
 */
// Без субагентов (Agent): каждый — отдельное окно контекста, токены умножаются.
export const CLAUDE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit', 'Bash', 'WebSearch', 'WebFetch', 'Skill', 'TodoWrite'] as const;
/** Без вопроса: навыки и список дел. Веб решает политика оркестратора. */
export const AUTO_TOOLS = ['Skill', 'TodoWrite'] as const;

/**
 * Команды без подтверждения: тесты и сборка. Всё остальное, что требует подтверждения,
 * отклоняется само (--permission-prompts none), а простые команды только для чтения Claude Code
 * пропускает сам — поэтому опасное запрещено ещё и явно.
 */
export const ALLOWED_COMMANDS = ['npm test', 'npm run test', 'npm run build', 'npm run lint', 'npm run typecheck', 'npm run check', 'node --test', 'npx vitest', 'npx tsc'];
export const DENIED_COMMANDS = [
  'git push',
  'git remote',
  'curl',
  'wget',
  'Invoke-WebRequest',
  'Invoke-RestMethod',
  'iwr',
  'irm',
  'npx -y',
  'ssh',
  'scp',
  'sudo',
  'git config',
];
/** Что acceptEdits разрешил бы сам: в сессии только с вопросом (правило ask проверяется раньше режима). */
const SESSION_ASK_COMMANDS = ['rm', 'rmdir', 'mv'];

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
export const READONLY_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Skill', 'TodoWrite'] as const;

/** Учётки раннера: в сессии (с папкой и без, и в plan) модель их не читает. Единственное место для runner.env у Claude. */
const CREDENTIAL_DIRS = ['~/.ssh', '~/.config/gh', '~/.config/git', '~/.aws', '~/.gnupg', '~/.claude', '~/.codex'];
const CREDENTIAL_FILES = ['~/.git-credentials', '~/.netrc', '~/.npmrc', '~/.claude.json'];
const RUNNER_ENV = '/etc/kityz/runner.env';
/** Якоря `~/` и `//` — по документации permissions. Каталог двумя правилами: `/**` накрывает файлы внутри, а сам каталог нужен для Grep и Glob с path на него. */
const CREDENTIAL_READ_RULES = [...CREDENTIAL_DIRS.flatMap((d) => [`Read(${d})`, `Read(${d}/**)`]), ...CREDENTIAL_FILES.map((f) => `Read(${f})`), `Read(/${RUNNER_ENV})`];

/**
 * Песочница ОС для Bash агента (bubblewrap в изолированном дистрибутиве; ключи проверены по бинарнику 2.1.287):
 * запись — только рабочая папка (по умолчанию), сеть — только `network`, учётки CLI и логи раннера не читаются.
 * Без авто-разрешения: каждая команда всё равно проходит политику оркестратора; выйти из песочницы нельзя.
 * `filesystem.denyRead`, `denyWrite` и `failIfUnavailable` сверены с бинарником 2.1.319 и документацией.
 */
export function sandboxSettings(network: readonly string[], protect?: EngineRequest['protect'], session = false) {
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [...network], allowLocalBinding: false },
      filesystem: { denyRead: [...new Set(['~/.claude', '~/.claude.json', '~/.codex', '~/runs', '/opt/kityz', ...(session ? [...CREDENTIAL_DIRS, ...CREDENTIAL_FILES, RUNNER_ENV] : []), ...(protect?.denyRead ?? [])])], ...(protect && { denyWrite: [...protect.denyWrite] }) },
    },
  };
}

/** Сессию Claude держат deny-правила и своя песочница (KTD3), её аргументы не меняются. */
const wrapped = (r: EngineRequest) => !!r.bwrap && !r.mode;

function claudeArgs(r: EngineRequest, platform: NodeJS.Platform = process.platform): string[] {
  const tools = platform === 'win32' ? [...CLAUDE_TOOLS, 'PowerShell'] : CLAUDE_TOOLS;
  const shells = platform === 'win32' ? ['Bash', 'PowerShell'] : ['Bash'];
  const rules = (cmds: string[]) => shells.flatMap((sh) => cmds.map((c) => `${sh}(${c}:*)`));
  const read = isReadOnly(r);
  // plan и сессия без папки ни о чём не спрашивают — MCP им не нужен
  const mcp = r.mode && read ? undefined : r.mcp;
  // в сессии команды не разрешаются заранее: модель может переписать скрипты package.json; без папки утекать нечему — веб разрешён
  const allowed = [...(read || r.mode ? [] : rules(ALLOWED_COMMANDS)), ...AUTO_TOOLS, ...(mcp ? ['mcp__team'] : []), ...(r.mode && !r.protect ? ['WebFetch', 'WebSearch'] : [])];
  // `//` — абсолютный путь в правиле. Write отдельно не запрещаем: правило Write(путь) CLI принимает, но не сопоставляет, запись закрывает Edit (2.1.319)
  const protectRules = [...(r.protect?.denyRead ?? []).map((p) => `Read(/${p})`), ...(r.protect?.denyWrite ?? []).map((p) => `Edit(/${p})`), ...(r.mode ? CREDENTIAL_READ_RULES : [])];
  const access = read
    ? // только чтение: --restricted убирает shell-инструменты и держит файловые в рабочей папке
      ['--restricted', '--tools', READONLY_TOOLS.join(','), ...(protectRules.length ? ['--disallowedTools', ...protectRules] : [])]
    : // правки в рабочей папке — сами (в режиме ask — с вопросом); остальное, что требует подтверждения, — через request_approval Team MCP
      ['--permission-mode', r.mode === 'ask' ? 'default' : 'acceptEdits', '--tools', tools.join(','), '--disallowedTools', ...rules(DENIED_COMMANDS), ...protectRules];
  // один JSON на единственный --settings: песочница, защита папки и правила ask
  const settings = { ...(r.sandbox && sandboxSettings(r.sandbox.network, r.protect, !!r.mode)), ...(r.mode && !read && { permissions: { ask: rules(SESSION_ASK_COMMANDS) } }) };
  const cmd = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    // под учёткой владельца — без его настроек, хуков, плагинов и CLAUDE.md; у отдельной учётки агентов — её навыки и плагины.
    // MCP — только team в любом случае. Не --safe-mode: он выключает и MCP из --mcp-config (проверено на 2.1.285).
    '--setting-sources', r.extensions ? 'user' : '',
    '--strict-mcp-config',
    ...(mcp ? ['--mcp-config', JSON.stringify({ mcpServers: { team: mcp } })] : []),
    ...(Object.keys(settings).length ? ['--settings', JSON.stringify(settings)] : []),
    // с Team MCP всё, что не разрешено и не запрещено флагами, решает политика оркестратора (approval_prompt): allow / deny / спросить владельца
    ...(mcp ? ['--permission-prompts', 'host', '--permission-prompt-tool', 'mcp__team__approval_prompt'] : ['--permission-prompts', 'none']),
    ...access,
    ...(allowed.length ? ['--allowedTools', ...allowed] : []),
    ...(r.addDirs?.length ? ['--add-dir', ...r.addDirs] : []),
    '--max-turns', String(r.maxTurns),
    ...(r.resume ? ['--resume', r.resume] : []),
    ...(r.systemPrompt ? ['--append-system-prompt', r.systemPrompt] : []),
    ...(r.model ? ['--model', r.model] : []),
    ...(r.effort ? ['--effort', r.effort] : []),
  ];
  // .claude.json может ещё не быть, каталог входа есть всегда
  return wrapped(r) ? [...bwrapArgs(r, [['--bind', '.claude'], ['--bind-try', '.claude.json']]), 'claude', ...cmd] : cmd;
}

/** Короткое описание вызова инструмента: для событий и для «что было заблокировано». */
function toolEvent(name: string, input: Record<string, unknown>, cwd: string): AgentEvent {
  const path = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path) ?? str(input.pattern) ?? str(input.url) ?? str(input.query);
  if (READ_TOOLS.has(name)) return withField('reading', 'path', path && rel(path, cwd));
  if (EDIT_TOOLS.has(name)) return withField('editing', 'path', path && rel(path, cwd));
  if (SHELL_TOOLS.has(name)) return withField('running', 'command', str(input.command));
  if (name.startsWith('mcp__team__')) return teamToolEvent(name.slice('mcp__team__'.length), input) ?? withField('running', 'command', name);
  return withField('running', 'command', name);
}

function describe(e: AgentEvent, tool: string): string {
  if (e.type === 'running' && e.command && e.command !== tool) return `${tool}: ${e.command}`;
  if ((e.type === 'reading' || e.type === 'editing') && e.path) return `${tool}: ${e.path}`;
  return tool;
}

/** Загрузка окна лимита, с которой движок считается `low`. */
const LOW_UTILIZATION = 0.9;

function claudeParser(cwd: string): EngineParser {
  let sessionId: string | undefined;
  let result: Record<string, unknown> | undefined;
  let turns = 0;
  /** Последний rate_limit_event, где запрос уже не разрешён: время сброса лимита подписки. */
  let limitResetAt: string | undefined;
  let warned = false;
  const tools = new Map<string, string>(); // tool_use_id → описание, для permission_denied

  const outcome = (exitCode: number | null): EngineOutcome => {
    const base = sessionId ? { sessionId } : {};
    if (!result) return { ...base, status: 'failed', error: `claude exited with code ${exitCode} without a result` };
    const text = str(result.result);
    if (result.subtype === 'success' && result.is_error !== true) return { ...base, status: 'done', summary: clip(text ?? '') };
    if (limitResetAt) return { ...base, status: 'limit', resetAt: limitResetAt, error: clip(text ?? 'usage limit reached') };
    // вход истёк (OAuth не обновился, ключ отозван) — как лимит: движок отдыхает 30 мин, задачу берёт запасной движок
    if (AUTH_FAILED.test(text ?? '')) return { ...base, status: 'limit', resetAt: new Date(Date.now() + 30 * 60_000).toISOString(), error: clip(`login expired: ${text}`) };
    // неизвестная модель приходит как subtype "success" + is_error + api_error_status 404
    const why =
      result.subtype === 'error_max_turns'
        ? `max turns reached (${String(result.num_turns ?? '?')})`
        : result.api_error_status
          ? `API error ${String(result.api_error_status)}`
          : String(result.subtype ?? 'error');
    return { ...base, status: 'failed', error: clip(text ? `${why}: ${text}` : why) };
  };

  return {
    outcome,

    get turns() {
      return turns;
    },

    line(msg) {
      if (!isObj(msg)) return [];
      const out: AgentEvent[] = [];
      if (msg.type === 'system' && msg.subtype === 'init') {
        sessionId = str(msg.session_id);
        out.push(withField('started', 'sessionId', sessionId));
      } else if (msg.type === 'system' && msg.subtype === 'permission_denied') {
        const tool = str(msg.tool_name) ?? 'tool';
        out.push({ type: 'needs_approval', action: clip(tools.get(str(msg.tool_use_id) ?? '') ?? tool, 500) });
      } else if (msg.type === 'assistant' && isObj(msg.message) && Array.isArray(msg.message.content)) {
        for (const b of msg.message.content) {
          if (!isObj(b)) continue;
          if (b.type === 'thinking') out.push({ type: 'thinking' });
          else if (b.type === 'text' && str(b.text)) out.push({ type: 'message', text: clip(b.text as string) });
          else if (b.type === 'tool_use') {
            turns++;
            const name = str(b.name) ?? 'tool';
            const e = toolEvent(name, isObj(b.input) ? b.input : {}, cwd);
            if (str(b.id)) tools.set(b.id as string, describe(e, name));
            out.push(e);
          }
        }
      } else if (msg.type === 'rate_limit_event' && isObj(msg.rate_limit_info)) {
        // status: allowed / allowed_warning — работаем дальше; иначе (rejected) — лимит, resetsAt в секундах
        const info = msg.rate_limit_info;
        if (!String(info.status ?? '').startsWith('allowed') && typeof info.resetsAt === 'number') {
          limitResetAt = new Date(info.resetsAt * 1000).toISOString();
        } else if (!warned) {
          // «лимит близко»: allowed_warning или окно (5 ч / неделя) загружено на 90% и больше — один раз за запуск
          const windows = isObj(info.unifiedWindows) ? Object.values(info.unifiedWindows).filter(isObj) : [];
          const hot = windows.find((w) => typeof w.utilization === 'number' && w.utilization >= LOW_UTILIZATION);
          const at = hot?.resetsAt ?? info.resetsAt;
          if (info.status === 'allowed_warning' || hot) {
            warned = true;
            out.push(withField('limit_warning', 'resetAt', typeof at === 'number' ? new Date(at * 1000).toISOString() : undefined));
          }
        }
      } else if (msg.type === 'result') {
        result = msg;
        const u = isObj(msg.usage) ? msg.usage : {};
        const usage = usageEvent({ input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, costUsd: msg.total_cost_usd });
        if (usage) out.push(usage);
        const o = outcome(0);
        if (o.status === 'done') out.push({ type: 'done', summary: o.summary ?? '' });
        else if (o.status === 'limit') out.push(withField('limit_reached', 'resetAt', o.resetAt));
        else out.push({ type: 'error', message: o.error ?? 'failed' });
      }
      return out;
    },
  };
}

/** Ошибки входа claude CLI. */
export const AUTH_FAILED = /failed to authenticate|oauth (session|token) (has )?expired|invalid api key|please run \/login|not logged in/i;

export const claude: EngineSpec = { id: 'claude', bin: 'claude', launcher: (r) => (wrapped(r) ? 'bwrap' : undefined), args: claudeArgs, parser: claudeParser, enforcesMaxTurns: true };
