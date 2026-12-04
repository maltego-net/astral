// Схема .env оркестратора (отдельно от main.ts: из неё генерируется docs/CONFIG.md — scripts/config-doc.mjs).
import { z } from 'zod';
import { HOLIDAY_REGIONS, MachineId } from '@kityz/core';
import { DEFAULT_MODEL_MAP, ModelMap } from './routing.ts';
import { DEFAULT_SLOTS, EngineSlots } from './dispatcher.ts';

const Token = z.string().min(32, 'token must be at least 32 characters');
export const Env = z.object({
  APP_TOKEN: Token,
  RUNNER_TOKENS: z
    .string()
    .default('{}')
    .transform((s, ctx) => {
      try {
        return JSON.parse(s) as unknown;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'RUNNER_TOKENS must be JSON: {"home-pc":"..."}' });
        return z.NEVER;
      }
    })
    .pipe(z.record(MachineId, Token))
    .refine((t) => new Set(Object.values(t)).size === Object.keys(t).length, 'each machine needs its own token'),
  /** Десктоп-острова (4.8): `{"desktop-pc":"..."}`, права — только ISLAND_ROUTES. */
  DEVICE_TOKENS: z
    .string()
    .default('{}')
    .transform((s, ctx) => {
      try {
        return JSON.parse(s) as unknown;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'DEVICE_TOKENS must be JSON: {"desktop-pc":"..."}' });
        return z.NEVER;
      }
    })
    .pipe(z.record(MachineId, Token))
    .refine((t) => new Set(Object.values(t)).size === Object.keys(t).length, 'each device needs its own token'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(7420),
  /** Относительный путь считается от корня репо. */
  DB_PATH: z.string().default('data/kityz.db'),
  /** Класс модели → модель CLI: {"claude":{"strong":"sonnet","light":"haiku"},"codex":{...}}. */
  MODEL_MAP: z
    .string()
    .optional()
    .transform((s, ctx) => {
      if (!s) return DEFAULT_MODEL_MAP;
      try {
        return JSON.parse(s) as unknown;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'MODEL_MAP must be JSON' });
        return z.NEVER;
      }
    })
    .pipe(ModelMap),
  /** Web Push (npm run vapid). Все три или ни одного — без них пуши выключены. */
  VAPID_PUBLIC_KEY: z.string().min(1).optional(),
  VAPID_PRIVATE_KEY: z.string().min(1).optional(),
  /** Сколько агент ждёт ответа на вопрос / запрос одобрения, прежде чем запуск паркуется. */
  APPROVAL_WAIT_SECONDS: z.coerce.number().int().positive().max(1080).default(600), // < тайм-аута вызова MCP в CLI (20 мин)
  /** Очередь (шаг 3.1). */
  ENGINE_SLOTS: z
    .string()
    .optional()
    .transform((s, ctx) => {
      if (!s) return DEFAULT_SLOTS;
      try {
        return JSON.parse(s) as unknown;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'ENGINE_SLOTS must be JSON: {"claude":{"main":1,"fast":1},...}' });
        return z.NEVER;
      }
    })
    .pipe(EngineSlots),
  LIMIT_UNKNOWN_COOLDOWN_MIN: z.coerce.number().positive().max(24 * 60).default(60),
  AGENT_DAILY_JOB_CAP: z.coerce.number().int().min(1).max(1000).default(30),
  USER_TZ: z
    .string()
    // по умолчанию — пояс системы; мастер установки спрашивает (6.6)
    .default(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, 'USER_TZ must be an IANA time zone like Europe/Berlin'),
  /** Тихие часы (2.7): ночью коты только двигаются (4.4). Пусто — без тихих часов. */
  QUIET_HOURS: z.string().regex(/^(\d\d:\d\d-\d\d:\d\d)?$/, 'QUIET_HOURS looks like 23:00-08:00').default('23:00-08:00'),
  /** Праздники котов (4.5). */
  CELEBRATIONS_PER_AGENT_DAY: z.coerce.number().int().min(0).max(50).default(3),
  STRONG_THRESHOLD: z.coerce.number().int().min(1).max(20).default(3),
  STRONG_MIN_MINUTES: z.coerce.number().int().min(1).max(24 * 60).default(30),
  /** Лимиты инструментов команды (шаг 3.3). */
  PINGPONG_MAX: z.coerce.number().int().min(1).max(20).default(3),
  CREATE_TASK_PER_JOB: z.coerce.number().int().min(0).max(100).default(5),
  CREATE_TASK_PER_DAY: z.coerce.number().int().min(0).max(1000).default(20),
  TOOL_CALLS_PER_MIN: z.coerce.number().int().min(1).max(600).default(30),
  /** Сколько раз задача может сменить движок по лимиту (шаг 3.4). */
  MAX_ENGINE_SWITCHES: z.coerce.number().int().min(0).max(20).default(4),
  // эпики (шаг 3.6): подзадач в плане, сколько копить события, пробуждений Lead на эпик в сутки
  EPIC_MAX_SUBTASKS: z.coerce.number().int().min(1).max(30).default(8),
  LEAD_DEBOUNCE_MIN: z.coerce.number().min(0).max(240).default(10),
  LEAD_WAKES_PER_EPIC_DAY: z.coerce.number().int().min(1).max(50).default(6),
  // уборка (шаг 3.8): сроки хранения в днях
  RETENTION_DAYS: z.coerce.number().min(0).max(365).default(7),
  BRANCH_RETENTION_DAYS: z.coerce.number().min(0).max(3650).default(30),
  LOG_RETENTION_DAYS: z.coerce.number().min(1).max(3650).default(90),
  /** Obsidian vault: память и handoff агентов дублируются в <vault>/<memory_dir>/. Пусто — только БД. */
  VAULT_PATH: z.string().min(1).optional(),
  /** Vault (5.1): sync — git-синхронизация (только сервер; на ПК git ведёт obsidian-git). */
  VAULT_GIT: z.enum(['off', 'sync']).default('off'),
  /** 5.8: normal | propose-only | readonly — подключение настоящего vault по шагам (docs/VAULT.md, Go live). */
  VAULT_MODE: z.enum(['normal', 'propose-only', 'readonly']).default('normal'),
  VAULT_MAX_READ_KB: z.coerce.number().int().min(16).max(16 * 1024).default(1024),
  /** Deploy key только для vault-репо (с записью), для VAULT_GIT=sync. */
  VAULT_GIT_SSH_KEY: z.string().min(1).optional(),
  /** Имя vault в ссылках «Open in Obsidian» (5.4); по умолчанию — имя папки VAULT_PATH. */
  VAULT_NAME: z.string().min(1).optional(),
  /** Названия дней и месяцев в шаблонах vault ({{date:dddd, D MMMM YYYY}}), 5.5. */
  TEMPLATE_LOCALE: z.enum(['en', 'ru', 'de']).default('en'),
  LEGAL_NOTE_LANG: z.string().regex(/^[a-z]{2}$/).default('en'),
  /** Праздники для сроков Legal (6.6): пусто — только выходные; DE — федеральные; DE-BY, DE-NW… — плюс праздники земли. */
  HOLIDAY_REGION: z.enum(HOLIDAY_REGIONS as [string, ...string[]]).default(''),
  /** Dura Mater (Second Brain): адрес в Tailscale и read-токен; без обоих — связки нет. */
  DURA_URL: z.string().url().optional(),
  DURA_TOKEN: z.string().min(16).optional(),
  /** Токен с --agent для dura_search и dura_get: карантин и исключения поиска действуют только на него. Нет — агенты ищут по индексу vault. */
  DURA_AGENT_TOKEN: z.string().min(16).optional(),
  /** Ключ шифрования секретов в БД (ссылки календарей, 5.3): 32 байта base64, npm run secret. */
  SECRETS_KEY: z
    .string()
    .optional()
    .refine((k) => !k || Buffer.from(k, 'base64').length === 32, 'SECRETS_KEY must be 32 bytes in base64 (npm run secret)'),
  /** Рабочие часы календаря: шкала дня и свободные окна. */
  CALENDAR_WORK_HOURS: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/, 'CALENDAR_WORK_HOURS looks like 07:00-23:00').default('07:00-23:00'),
  EVENT_DEFAULT_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(60),
  VAPID_SUBJECT: z.string().regex(/^(mailto:|https:\/\/)/, 'mailto:you@example.com or https://…').optional(),
});
