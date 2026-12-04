// Точка входа: `npm run dev:orchestrator` из корня репо. Настройки — из .env в корне.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { openDb } from './db.ts';
import { buildApp } from './app.ts';
import { secretsKey } from './secrets.ts';
import { loadAgents } from './personas.ts';
import { Env } from './env.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const env = Env.safeParse(process.env);
if (!env.success) {
  console.error(`Invalid .env:\n${z.prettifyError(env.error)}\nSee .env.example.`);
  process.exit(1);
}
const { APP_TOKEN, RUNNER_TOKENS, DEVICE_TOKENS, HOST, PORT, DB_PATH, MODEL_MAP, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, APPROVAL_WAIT_SECONDS, ENGINE_SLOTS, LIMIT_UNKNOWN_COOLDOWN_MIN, AGENT_DAILY_JOB_CAP, USER_TZ, QUIET_HOURS, CELEBRATIONS_PER_AGENT_DAY, STRONG_THRESHOLD, STRONG_MIN_MINUTES, PINGPONG_MAX, CREATE_TASK_PER_JOB, CREATE_TASK_PER_DAY, TOOL_CALLS_PER_MIN, VAULT_PATH, VAULT_GIT, VAULT_MODE, VAULT_MAX_READ_KB, VAULT_GIT_SSH_KEY, VAULT_NAME, TEMPLATE_LOCALE, LEGAL_NOTE_LANG, HOLIDAY_REGION, DURA_URL, DURA_TOKEN, DURA_AGENT_TOKEN, SECRETS_KEY, CALENDAR_WORK_HOURS, EVENT_DEFAULT_MINUTES, MAX_ENGINE_SWITCHES, EPIC_MAX_SUBTASKS, LEAD_DEBOUNCE_MIN, LEAD_WAKES_PER_EPIC_DAY, RETENTION_DAYS, BRANCH_RETENTION_DAYS, LOG_RETENTION_DAYS } = env.data;
if (Object.values(DEVICE_TOKENS).includes(APP_TOKEN) || Object.values(DEVICE_TOKENS).some((t) => Object.values(RUNNER_TOKENS).includes(t))) {
  console.error('Invalid .env: DEVICE_TOKENS must differ from APP_TOKEN and RUNNER_TOKENS.');
  process.exit(1);
}
const vapidSet = [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT].filter(Boolean).length;
if (vapidSet !== 0 && vapidSet !== 3) {
  console.error('Invalid .env: set all of VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (npm run vapid) or none.');
  process.exit(1);
}
const vapid = vapidSet === 3 ? { publicKey: VAPID_PUBLIC_KEY!, privateKey: VAPID_PRIVATE_KEY!, subject: VAPID_SUBJECT! } : null;

let agents;
try {
  agents = loadAgents(REPO_ROOT);
} catch (e) {
  console.error(`Invalid persona: ${(e as Error).message}`);
  process.exit(1);
}

// версия сборки для клиента (4.7): из корневого package.json и git; без git — 'dev'
const version = (() => {
  let commit = 'dev';
  try {
    // репо принадлежит пользователю деплоя, а оркестратор работает под kityz — git отказывает без safe.directory (точный путь, не *)
    commit = execFileSync('git', ['-c', `safe.directory=${REPO_ROOT.replaceAll('\\', '/').replace(/\/$/, '')}`, 'rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }).trim();
  } catch {}
  const v = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version?: string }).version ?? '0.0.0';
  // KITYZ_DEMO ставит только scripts/demo.mjs (временная БД, выдуманные данные)
  // KITYZ_UNISOLATED ставит npm run setup, когда от изоляции агентов отказались: постоянный баннер в приложении
  return { version: v, commit, ...(process.env.KITYZ_DEMO === '1' && { demo: true }), ...(process.env.KITYZ_UNISOLATED === '1' && { unisolated: true }) };
})();

const db = openDb(DB_PATH === ':memory:' ? DB_PATH : path.resolve(REPO_ROOT, DB_PATH));
// блобы вложений — рядом с базой (data/attachments), в gitignore вместе с data/

const app = await buildApp({
  db,
  appToken: APP_TOKEN,
  runnerTokens: RUNNER_TOKENS,
  deviceTokens: DEVICE_TOKENS,
  agents,
  modelMap: MODEL_MAP,
  vapid,
  approvalTimeoutMs: APPROVAL_WAIT_SECONDS * 1_000,
  engineSlots: ENGINE_SLOTS,
  limitCooldownMs: LIMIT_UNKNOWN_COOLDOWN_MIN * 60_000,
  dailyJobCap: AGENT_DAILY_JOB_CAP,
  userTz: USER_TZ,
  version,
  ...(DB_PATH !== ':memory:' && { attachmentsDir: path.join(path.dirname(path.resolve(REPO_ROOT, DB_PATH)), 'attachments') }),
  ...(QUIET_HOURS && { quietHours: QUIET_HOURS }),
  // робот-браузер (6.2): сокет browserd; на ПК обычно нет
  ...(process.env.BROWSERD_SOCKET && { browserSocket: process.env.BROWSERD_SOCKET }),
  maxEngineSwitches: MAX_ENGINE_SWITCHES,
  janitor: { retentionDays: RETENTION_DAYS, branchRetentionDays: BRANCH_RETENTION_DAYS, logRetentionDays: LOG_RETENTION_DAYS },
  celebrations: { perDay: CELEBRATIONS_PER_AGENT_DAY, threshold: STRONG_THRESHOLD, minMinutes: STRONG_MIN_MINUTES },
  epics: { maxSubtasks: EPIC_MAX_SUBTASKS, debounceMs: LEAD_DEBOUNCE_MIN * 60_000, wakesPerDay: LEAD_WAKES_PER_EPIC_DAY },
  teamLimits: { pingPongMax: PINGPONG_MAX, createTaskPerJob: CREATE_TASK_PER_JOB, createTaskPerDay: CREATE_TASK_PER_DAY, toolCallsPerMin: TOOL_CALLS_PER_MIN },
  ...(VAULT_PATH && { vaultPath: path.resolve(REPO_ROOT, VAULT_PATH), vaultGit: VAULT_GIT, vaultMode: VAULT_MODE, vaultMaxReadKb: VAULT_MAX_READ_KB, ...(VAULT_GIT_SSH_KEY && { vaultSshKey: VAULT_GIT_SSH_KEY }), ...(VAULT_NAME && { vaultName: VAULT_NAME }) }),
  secretsKey: secretsKey(SECRETS_KEY),
  templateLocale: TEMPLATE_LOCALE,
  legalNoteLang: LEGAL_NOTE_LANG,
  holidayRegion: HOLIDAY_REGION,
  ...(DURA_URL && DURA_TOKEN && { dura: { url: DURA_URL, token: DURA_TOKEN } }),
  ...(DURA_URL && DURA_AGENT_TOKEN && { duraAgent: { url: DURA_URL, token: DURA_AGENT_TOKEN } }),
  brief: { start: true },
  // Activity (6.5): проверки сервера (бэкапы, health.json root-сборщика) — только на Linux-сервере
  ...(process.platform === 'linux' && DB_PATH !== ':memory:' && (() => {
    const dbFile = path.resolve(REPO_ROOT, DB_PATH);
    return { server: { dataDir: path.dirname(dbFile), dbFile, healthFile: path.join(path.dirname(dbFile), 'health', 'health.json') } };
  })()),
  calendar: { workHours: { from: CALENDAR_WORK_HOURS.slice(0, 5), to: CALENDAR_WORK_HOURS.slice(6) }, defaultMinutes: EVENT_DEFAULT_MINUTES },
  logger: { level: 'info' },
});

const shutdown = async () => {
  await app.close();
  db.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({ host: HOST, port: PORT });
// Только после того как порт наш: второй экземпляр падает на EADDRINUSE и не трогает статусы работающего.
// Раннеры не успеют подключиться раньше: их I/O обработается после этого синхронного кода.
db.machines.allOffline();
app.log.info(`machines with tokens: ${Object.keys(RUNNER_TOKENS).join(', ') || 'none'}`);
