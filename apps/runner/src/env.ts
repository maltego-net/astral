// Схема .env раннера (отдельно от main.ts: из неё генерируется docs/CONFIG.md — scripts/config-doc.mjs).
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ENGINE_IDS, MachineId } from '@kityz/core';

export const Env = z.object({
  MACHINE_ID: MachineId,
  RUNNER_TOKEN: z.string().min(32).optional(),
  /** Запасной вариант для одной машины с общим .env: токен берётся из RUNNER_TOKENS[MACHINE_ID]. */
  RUNNER_TOKENS: z.string().optional(),
  ORCHESTRATOR_URL: z.url({ protocol: /^wss?$/ }).optional(),
  PORT: z.coerce.number().int().default(7420),
  /** Белый список через разделитель путей ОС: `;` на Windows, `:` на Linux. */
  RUNNER_ROOTS: z.string().min(1),
  RUNNER_NAME: z.string().min(1).max(64).default(os.hostname()),
  RUNNER_ENGINES: z.string().default(ENGINE_IDS.join(',')),
  RUNNER_WORKTREES: z.string().default(path.join(os.homedir(), '.kityz', 'worktrees')),
  /** Потолок времени на один запуск движка. */
  JOB_MAX_MINUTES: z.coerce.number().positive().default(30),
  /** Только dev: после n событий-инструментов убить CLI и сообщить limit (проверка handoff и переключения). */
  KITYZ_SIMULATE_LIMIT_AFTER: z.coerce.number().int().positive().optional(),
  /** Только dev: запуски на этих движках сразу отвечают limit без CLI (`claude` или `claude,codex`). */
  KITYZ_SIMULATE_LIMIT: z.string().optional(),
  NODE_ENV: z.string().optional(),
  /** Где работает модель: wsl — изолированный дистрибутив (по умолчанию на Windows), local — процесс раннера (без изоляции). */
  RUNNER_EXECUTOR: z.enum(['wsl', 'local']).default(process.platform === 'win32' ? 'wsl' : 'local'),
  WSL_DISTRO: z.string().regex(/^[A-Za-z0-9._-]+$/).default('kityz'),
  /**
   * Навыки и плагины учётки, под которой работает раннер (1/0). По умолчанию — да на Linux (сервер: отдельная учётка crew),
   * нет на Windows (там local — это учётка владельца).
   */
  AGENT_EXTENSIONS: z.enum(['0', '1']).optional(),
  /** Репо на Windows → точка монтирования в дистрибутиве (только на чтение): {"C:\\work\\crew-sandbox":"/src/crew-sandbox"}. */
  WSL_MOUNTS: z.string().default('{}'),
});
