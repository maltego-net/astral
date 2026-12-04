// Codex: `codex exec --json -`, промпт через stdin. Формат — test/fixtures/codex-*.jsonl.
import type { AgentEvent } from '@kityz/core';
import { MCP_TOOL_TIMEOUT_MS, bwrapArgs, clip, isObj, isReadOnly, rel, str, teamToolEvent, usageEvent, withField, type EngineOutcome, type EngineParser, type EngineRequest, type EngineSpec } from './common.ts';

/** Чего агенту не нужно никогда: хуки, встроенные инструменты вне задачи и субагенты (multi_agent — токены умножаются). */
const ISOLATION_FLAGS = ['apps', 'hooks', 'tool_suggest', 'image_generation', 'browser_use', 'computer_use', 'multi_agent'].flatMap((f) => ['--disable', f]);
/** Под учёткой владельца ещё и без его скиллов и плагинов из CODEX_HOME; у отдельной учётки агентов они нужны. */
const PERSONAL_FLAGS = [...['plugins', 'remote_plugin', 'skill_search'].flatMap((f) => ['--disable', f]), '-c', 'skills.include_instructions=false'];

function codexArgs(r: EngineRequest, platform: NodeJS.Platform = process.platform): string[] {
  const sandbox = isReadOnly(r) ? 'read-only' : 'workspace-write';
  const cmd = [
    // живой веб-поиск: флаг верхнего уровня, до подкоманды; в сессии с папкой выключен — запросы унесли бы её содержимое
    ...(r.web && !(r.mode && r.protect) ? ['--search'] : []),
    'exec',
    // рабочая папка агента — не обязательно git-репозиторий (Sweden), а trust из config.toml мы не читаем (--ignore-user-config);
    // флаг уровня exec — до подкоманды resume
    '--skip-git-repo-check',
    // resume: id сессии — позиционный аргумент перед `-`; флага -s у `exec resume` нет, песочница — через -c
    ...(r.resume ? ['resume'] : []),
    '--json',
    // без ~/.codex/config.toml владельца (MCP-серверы, профили); всё нужное — явными -c
    '--ignore-user-config',
    // ...но скиллы и плагины из CODEX_HOME грузятся и без config.toml — выключаем (проверено вживую, docs/research/agent-isolation.md)
    ...ISOLATION_FLAGS,
    ...(r.extensions ? [] : PERSONAL_FLAGS),
    ...(r.resume ? ['-c', `sandbox_mode="${sandbox}"`] : ['-s', sandbox]),
    // на Windows без этого workspace-write отклоняет любые команды ("blocked by policy")
    ...(platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
    // значение -c разбирается как TOML; JSON-строка — валидная базовая строка TOML
    ...(r.systemPrompt ? ['-c', `developer_instructions=${JSON.stringify(r.systemPrompt)}`] : []),
    ...(r.model ? ['-m', r.model] : []),
    // усилие рассуждения; у codex нет max — самое высокое у него xhigh
    ...(r.effort ? ['-c', `model_reasoning_effort="${r.effort === 'max' ? 'xhigh' : r.effort}"`] : []),
    ...(r.mcp ? teamMcpArgs(r.mcp) : []),
    ...(r.resume ? [r.resume] : []),
    '-',
  ];
  return r.mode || r.bwrap ? [...bwrapArgs(r, [['--bind', '.codex']]), 'codex', ...cmd] : cmd;
}

/** Team MCP для codex: значения -c — TOML, JSON-строки и массивы строк в нём валидны. */
function teamMcpArgs(m: NonNullable<EngineRequest['mcp']>): string[] {
  const env = Object.entries(m.env).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  return [
    '-c', `mcp_servers.team.command=${JSON.stringify(m.command)}`,
    '-c', `mcp_servers.team.args=${JSON.stringify(m.args)}`,
    '-c', `mcp_servers.team.env={${env.join(', ')}}`,
    // без этого при approval_policy=never codex отклоняет вызов MCP ("requires approval")
    '-c', 'mcp_servers.team.default_tools_approval_mode="approve"',
    '-c', `mcp_servers.team.tool_timeout_sec=${MCP_TOOL_TIMEOUT_MS / 1000}`,
  ];
}

/** `"...powershell.exe" -Command 'node --version'` / `bash -lc 'ls'` → сама команда. */
export function unwrapShell(cmd: string): string {
  const m =
    /^"?[^"]*?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+(['"])([\s\S]*)\1\s*$/i.exec(cmd) ??
    /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(cmd);
  return m?.[2] ?? cmd;
}

function codexParser(cwd: string): EngineParser {
  let sessionId: string | undefined;
  let lastMessage = '';
  let completed = false;
  let failed: string | undefined;
  let turns = 0;
  const errors: string[] = []; // некритичные ошибки потока (переподключения, лимиты) — в итог, если запуск упадёт

  const outcome = (exitCode: number | null): EngineOutcome => {
    const base = sessionId ? { sessionId } : {};
    if (completed && !failed) return { ...base, status: 'done', summary: clip(lastMessage) };
    const why = failed ?? `codex exited with code ${exitCode} without completing the turn`;
    return { ...base, status: 'failed', error: clip([why, ...errors.filter((e) => e !== why)].join('\n')) };
  };

  return {
    outcome,
    get turns() {
      return turns;
    },

    line(msg) {
      if (!isObj(msg)) return [];
      const item = isObj(msg.item) ? msg.item : undefined;
      switch (msg.type) {
        case 'thread.started':
          sessionId = str(msg.thread_id);
          return [withField('started', 'sessionId', sessionId)];
        case 'turn.started':
          return [{ type: 'thinking' }];
        case 'item.started':
          // команды показываем сразу, как начались; правки файлов — когда применены
          if (item?.type === 'command_execution') {
            turns++;
            return [withField('running', 'command', str(item.command) && unwrapShell(item.command as string))];
          }
          if (item?.type === 'mcp_tool_call' || item?.type === 'web_search') turns++;
          if (item?.type === 'mcp_tool_call') {
            const team = item.server === 'team' ? teamToolEvent(str(item.tool) ?? '', isObj(item.arguments) ? item.arguments : {}) : null;
            return [team ?? withField('running', 'command', [str(item.server), str(item.tool)].filter(Boolean).join('.'))];
          }
          if (item?.type === 'web_search') return [withField('reading', 'path', str(item.query))];
          return [];
        case 'item.completed':
          if (item?.type === 'agent_message' && str(item.text)) {
            lastMessage = item.text as string;
            return [{ type: 'message', text: clip(lastMessage) }];
          }
          if (item?.type === 'reasoning') return [{ type: 'thinking' }];
          if (item?.type === 'file_change') {
            turns++;
            const changes = Array.isArray(item.changes) ? item.changes.filter(isObj) : [];
            return changes.map((c) => withField('editing', 'path', str(c.path) && rel(c.path as string, cwd)));
          }
          if (item?.type === 'error' && str(item.message)) errors.push(item.message as string);
          return [];
        case 'turn.completed': {
          completed = true;
          const u = isObj(msg.usage) ? msg.usage : {};
          const usage = usageEvent({ input: u.input_tokens, output: u.output_tokens, cacheRead: u.cached_input_tokens });
          return [...(usage ? [usage] : []), { type: 'done', summary: clip(lastMessage) }];
        }
        case 'turn.failed': {
          failed = (isObj(msg.error) && str(msg.error.message)) || 'turn failed';
          return [{ type: 'error', message: clip(failed) }];
        }
        case 'error':
          if (str(msg.message)) errors.push(msg.message as string);
          return [];
        default:
          return [];
      }
    },
  };
}

export const codex: EngineSpec = { id: 'codex', bin: 'codex', launcher: (r) => (r.mode || r.bwrap ? 'bwrap' : undefined), args: codexArgs, parser: codexParser, enforcesMaxTurns: false };
