// Точка входа раннера: `npm run dev:runner` из корня репо. Настройки — из .env в корне.
import { findWhisper } from './voice.ts';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ENGINE_IDS, EngineId } from '@kityz/core';
import { Env } from './env.ts';
import { startRunner } from './runner.ts';
import { deployExec, type WslConfig } from './wsl.ts';
import { buildExec } from './bundle.ts';

function fail(msg: string): never {
  console.error(`Invalid runner config: ${msg}\nSee .env.example.`);
  process.exit(1);
}

const parsed = Env.safeParse(process.env);
if (!parsed.success) fail(z.prettifyError(parsed.error));
const env = parsed.data;

function token(): string {
  if (env.RUNNER_TOKEN) return env.RUNNER_TOKEN;
  try {
    const t = (JSON.parse(env.RUNNER_TOKENS ?? '{}') as Record<string, string>)[env.MACHINE_ID];
    if (t) return t;
  } catch {
    // значение не печатаем: там токены
    fail(`RUNNER_TOKENS is not valid JSON (keep it in single quotes in .env)`);
  }
  return fail(`set RUNNER_TOKEN (or RUNNER_TOKENS with an entry for ${env.MACHINE_ID})`);
}

const roots = env.RUNNER_ROOTS.split(path.delimiter).map((r) => r.trim()).filter(Boolean);
for (const r of roots) {
  if (!path.isAbsolute(r)) fail(`RUNNER_ROOTS entry is not absolute: ${r}`);
  if (!fs.existsSync(r)) fail(`RUNNER_ROOTS entry does not exist: ${r}`);
}

const engines = z.array(EngineId).min(1).safeParse(env.RUNNER_ENGINES.split(',').map((e) => e.trim()));
if (!engines.success) fail(`RUNNER_ENGINES must be a comma list of ${ENGINE_IDS.join(', ')}`);

// эмуляция лимита — только для разработки: в prod её не включить случайной строкой в .env
let simulateLimit: EngineId[] = [];
if (env.KITYZ_SIMULATE_LIMIT) {
  const sim = z.array(EngineId).safeParse(env.KITYZ_SIMULATE_LIMIT.split(',').map((e) => e.trim()));
  if (!sim.success) fail(`KITYZ_SIMULATE_LIMIT must be a comma list of ${ENGINE_IDS.join(', ')}`);
  if (env.NODE_ENV === 'production') console.warn('[runner] KITYZ_SIMULATE_LIMIT is ignored in production');
  else simulateLimit = sim.data;
}

let wsl: WslConfig | undefined;
if (env.RUNNER_EXECUTOR === 'wsl') {
  let mounts: Record<string, string>;
  try {
    mounts = z.record(z.string(), z.string().regex(/^\/src\/[\w.-]+$/)).parse(JSON.parse(env.WSL_MOUNTS));
  } catch {
    fail('WSL_MOUNTS must be JSON like {"C:\\\\work\\\\crew-sandbox":"/src/crew-sandbox"}');
  }
  wsl = { distro: env.WSL_DISTRO, mounts };
  try {
    console.log(`[runner] agents run in WSL distro ${env.WSL_DISTRO}: executor ${await deployExec(wsl, await buildExec())}`);
  } catch (e) {
    fail(`cannot prepare WSL distro ${env.WSL_DISTRO}: ${(e as Error).message}\nRun: powershell -ExecutionPolicy Bypass -File scripts\\wsl\\setup.ps1 (or set RUNNER_EXECUTOR=local — agents then run WITHOUT isolation)`);
  }
} else console.warn(process.platform === 'linux' ? '[runner] RUNNER_EXECUTOR=local: agent runs go through bwrap' : '[runner] RUNNER_EXECUTOR=local: agents run as this user, WITHOUT isolation (dev and tests only)');

const runner = startRunner({
  url: env.ORCHESTRATOR_URL ?? `ws://127.0.0.1:${env.PORT}/runner`,
  token: token(),
  machineId: env.MACHINE_ID,
  name: env.RUNNER_NAME,
  roots,
  engines: engines.data,
  worktreesDir: path.resolve(env.RUNNER_WORKTREES),
  runsDir: path.join(os.homedir(), '.kityz', 'runs'),
  scratchDir: path.join(os.homedir(), '.kityz', 'scratch'),
  jobTimeoutMs: env.JOB_MAX_MINUTES * 60_000,
  ...(env.KITYZ_SIMULATE_LIMIT_AFTER && { simulateLimitAfter: env.KITYZ_SIMULATE_LIMIT_AFTER }),
  ...(simulateLimit.length && { simulateLimit }),
  executor: env.RUNNER_EXECUTOR,
  extensions: env.AGENT_EXTENSIONS ? env.AGENT_EXTENSIONS === '1' : process.platform !== 'win32',
  ...(wsl && { wsl }),
  voice: findWhisper(process.env.WHISPER_DIR, process.env.WHISPER_MODEL),
});

console.log(`[runner] ${env.MACHINE_ID}: roots ${roots.join(', ')}; worktrees in ${path.resolve(env.RUNNER_WORKTREES)}`);

const shutdown = async () => {
  await runner.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const result = await runner.done;
process.exit(result.reason === 'fatal' ? 1 : 0);
