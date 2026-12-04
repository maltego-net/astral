// Запуск CLI движка: процесс, поток событий, сырой лог, отмена и лимит ходов.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { AgentEvent, EngineId } from '@kityz/core';
import { claude } from './claude.ts';
import { codex } from './codex.ts';
import { MCP_TOOL_TIMEOUT_MS, clip, detectLimit, type EngineOutcome, type EngineRequest, type EngineSpec } from './common.ts';

export const ENGINES: Record<EngineId, EngineSpec> = { claude, codex };

/**
 * Чего движок видеть не должен: наши токены (агент прочитал бы их через `env` и подключился как раннер),
 * API-ключи (работаем только на подписках — случайный ключ тихо включил бы оплату по API)
 * и служебные переменные родительской сессии Claude Code, если раннер запущен из неё.
 */
const HIDDEN_ENV = new Set([
  'APP_TOKEN',
  'RUNNER_TOKEN',
  'RUNNER_TOKENS',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
]);

export function engineEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // на Windows имена переменных без учёта регистра
  return Object.fromEntries(Object.entries(env).filter(([k]) => !HIDDEN_ENV.has(k.toUpperCase())));
}

export interface RunEngineOptions extends EngineRequest {
  engine: EngineId;
  /** Рабочая папка агента (worktree задачи). */
  cwd: string;
  signal: AbortSignal;
  /** Сюда пишется сырой вывод CLI: `<engine>.stdout.jsonl`, `<engine>.stderr.log` — для отладки и детектора лимитов. */
  logDir: string;
  onEvent: (e: AgentEvent) => void;
  /** Потолок времени на запуск; по истечении движок останавливается, итог failed. */
  timeoutMs?: number | undefined;
  /** Для тестов: запустить `file ...args <аргументы движка>` вместо настоящего CLI. */
  bin?: { file: string; args: string[] } | undefined;
}

const STDERR_TAIL = 4_000;
const RAW_TAIL_LINES = 200;
const RAW_TAIL_BYTES = 64 * 1024;

/** Кольцо последних N строк. */
function lastLines(n: number) {
  const buf: string[] = [];
  return {
    push(s: string) {
      for (const l of s.split(/\r?\n/)) if (l) buf.push(l);
      if (buf.length > n) buf.splice(0, buf.length - n);
    },
    text: () => buf.join('\n'),
  };
}

function killTree(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    // CLI запускает дочерние процессы (shell, node): child.kill() убил бы только верхний
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  const pid = child.pid;
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      child.kill(sig);
    }
  };
  signalGroup('SIGTERM');
  setTimeout(() => child.exitCode === null && signalGroup('SIGKILL'), 5_000).unref();
}

/** Запускает движок в `cwd` и дожидается конца. События — в `onEvent` по мере появления. Не бросает исключений. */
export async function runEngine(o: RunEngineOptions): Promise<EngineOutcome> {
  const spec = ENGINES[o.engine];
  const parser = spec.parser(o.cwd);
  await fs.promises.mkdir(o.logDir, { recursive: true });
  const outLog = fs.createWriteStream(path.join(o.logDir, `${o.engine}.stdout.jsonl`));
  const errLog = fs.createWriteStream(path.join(o.logDir, `${o.engine}.stderr.log`));

  let sawError = false;
  let sawLimit = false;
  const emit = (e: AgentEvent) => {
    if (e.type === 'error') sawError = true;
    if (e.type === 'limit_reached') sawLimit = true;
    o.onEvent(e);
  };

  const launcher = o.bin ? undefined : spec.launcher?.(o);
  const child = spawn(o.bin?.file ?? launcher ?? spec.bin, [...(o.bin?.args ?? []), ...spec.args(o)], {
    cwd: o.cwd,
    // claude ждёт ответа MCP-инструмента MCP_TOOL_TIMEOUT мс (ask_boss ждёт владельца)
    env: o.mcp ? { ...engineEnv(), MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS) } : engineEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32', // своя группа процессов — чтобы остановить всё дерево
  });

  type StopReason = 'cancelled' | 'max_turns' | 'timeout';
  let stopped: StopReason | undefined;
  const stop = (why: StopReason) => {
    if (stopped) return;
    stopped = why;
    killTree(child);
  };
  const onAbort = () => stop('cancelled');
  if (o.signal.aborted) onAbort();
  else o.signal.addEventListener('abort', onAbort, { once: true });
  const timer = o.timeoutMs ? setTimeout(() => stop('timeout'), o.timeoutMs) : undefined;

  let stderrTail = '';
  const tail = (s: string) => (stderrTail = (stderrTail + s).slice(-STDERR_TAIL));
  const rawOut = lastLines(RAW_TAIL_LINES);
  const rawErr = lastLines(RAW_TAIL_LINES);

  child.stdin.on('error', () => {}); // CLI может завершиться, не дочитав промпт
  child.stdin.end(o.prompt);
  child.stderr.on('data', (d: Buffer) => {
    errLog.write(d);
    tail(d.toString());
    rawErr.push(d.toString());
  });

  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const linesDone = new Promise<void>((r) => lines.once('close', () => r()));
  lines.on('line', (line) => {
    outLog.write(`${line}\n`);
    rawOut.push(line);
    if (!line.trim()) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      tail(`\n${line}`); // не-JSON в stdout — обычно предупреждение или ошибка CLI
      return;
    }
    if (stopped) return; // после stop() уже прочитанные строки (вплоть до done) не считаются событиями
    for (const e of parser.line(msg)) emit(e);
    if (!spec.enforcesMaxTurns && parser.turns > o.maxTurns) stop('max_turns');
  });

  const exit = await new Promise<{ code: number | null } | { spawnError: Error }>((resolve) => {
    child.once('error', (err) => resolve({ spawnError: err }));
    child.once('close', (code) => resolve({ code }));
  });
  if (!('spawnError' in exit)) await linesDone;
  o.signal.removeEventListener('abort', onAbort);
  clearTimeout(timer);
  await Promise.all([outLog, errLog].map((s) => new Promise((r) => s.end(r))));

  const exitCode = 'code' in exit ? exit.code : null;
  let out: EngineOutcome;
  if ('spawnError' in exit) out = { status: 'failed', error: launcher ? `cannot start ${launcher}, the sandbox this run requires; nothing ran without it: ${exit.spawnError.message}` : `cannot start ${spec.bin}: ${exit.spawnError.message}` };
  else if (stopped === 'cancelled') out = { ...parser.outcome(exitCode), status: 'cancelled' };
  else if (stopped === 'max_turns') out = { ...parser.outcome(exitCode), status: 'failed', error: `max turns exceeded (${o.maxTurns}), ${spec.id} stopped` };
  else if (stopped === 'timeout') out = { ...parser.outcome(exitCode), status: 'failed', error: `timed out after ${Math.round(o.timeoutMs! / 60_000)} min, ${spec.id} stopped` };
  else out = parser.outcome(exitCode);
  out.exitCode = exitCode;

  if (out.status === 'cancelled') {
    delete out.summary;
    delete out.error;
    return out;
  }
  if (out.status === 'done') return out;

  // failed или limit: хвост сырого вывода — сырьё для детектора лимитов
  const raw = [rawOut.text(), rawErr.text() && `--- stderr ---\n${rawErr.text()}`].filter(Boolean).join('\n');
  if (raw) out.rawTail = raw.length > RAW_TAIL_BYTES ? raw.slice(-RAW_TAIL_BYTES) : raw;
  if (stderrTail.trim()) out.error = clip(`${out.error ?? 'failed'}\n--- stderr ---\n${stderrTail.trim()}`, 8_000);

  if (out.status === 'failed' && !stopped) {
    const limit = detectLimit(`${out.error ?? ''}\n${raw}`);
    if (limit) {
      out.status = 'limit';
      if (limit.resetAt) out.resetAt = limit.resetAt;
    }
  }
  if (out.status === 'limit') {
    if (!sawLimit) emit(out.resetAt ? { type: 'limit_reached', resetAt: out.resetAt } : { type: 'limit_reached' });
  } else if (!sawError) emit({ type: 'error', message: clip(out.error ?? 'failed') });
  return out;
}
