#!/usr/bin/env node
// npm run setup (6.6): мастер установки — проверки, профиль, секреты, настройки, vault, изоляция агентов → .env (0600).
// Идемпотентный: токены и ключи из существующего .env остаются; перед перезаписью — diff ключей (секреты скрыты) и подтверждение.
//   npm run setup
//   npm run setup -- --non-interactive --profile single [--engines claude,codex|stub] [--tz Europe/Berlin] [--quiet-hours 23:00-08:00]
//        [--holiday-region DE-BY] [--vault <path>|none|example] [--isolation yes|no] [--port 7420] [--roots <dir>]
//        [--orchestrator-url wss://…/runner --runner-token … --machine-id …] [--push-contact mailto:…] [--yes] [--out .env]
// Всё, что требует root, печатается и выполняется только после «да».
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET_KEYS = new Set(['APP_TOKEN', 'SECRETS_KEY', 'VAPID_PRIVATE_KEY', 'RUNNER_TOKENS', 'RUNNER_TOKEN', 'DEVICE_TOKENS']);
const token = () => randomBytes(32).toString('base64url');

// ---------- .env: чтение, запись, diff ----------
/** KEY=value построчно; кавычки '…' и "…" снимаются (как node --env-file). */
export function parseEnv(text) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
    env[m[1]] = v;
  }
  return env;
}

/** JSON и пути с `\` — в одинарных кавычках: так их одинаково читают node --env-file, bash и systemd. */
const quote = (v) => (/[\s'"\\{};#]/.test(v) ? `'${v}'` : v);

export function renderEnv(env) {
  const lines = ['# Written by npm run setup — re-run it to change settings. Secrets: keep this file private (0600).', ''];
  // пустое значение пишется явно: QUIET_HOURS= — «без тихих часов», а не значение по умолчанию
  for (const [k, v] of Object.entries(env)) if (v !== undefined) lines.push(`${k}=${quote(String(v))}`);
  return lines.join('\n') + '\n';
}

/** Что изменится: added / changed / removed; значения секретов скрыты. */
export function envDiff(oldEnv, newEnv) {
  const show = (k, v) => (SECRET_KEYS.has(k) || /KEY|TOKEN|SECRET|PASSWORD/.test(k) ? '•••' : v);
  const out = [];
  for (const k of new Set([...Object.keys(oldEnv), ...Object.keys(newEnv)])) {
    const a = oldEnv[k], b = newEnv[k];
    if (a === b || (a === undefined && b === '')) continue;
    if (a === undefined) out.push(`+ ${k}=${show(k, b)}`);
    else if (b === undefined || b === '') out.push(`- ${k}`);
    else out.push(`~ ${k}: ${show(k, a)} → ${show(k, b)}`);
  }
  return out;
}

export function writeEnvFile(file, text, platform = process.platform) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  if (platform === 'win32') {
    // ACL: только текущий пользователь (наследование снято)
    spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`], { stdio: 'ignore' });
  } else fs.chmodSync(file, 0o600);
}

// ---------- план .env по ответам ----------
const machineId = () => (os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'my-pc').slice(0, 40);

/**
 * Новый .env из ответов мастера. Секреты из old переиспользуются (повторный запуск ничего не ломает).
 * a: { profile, platform, port, tz, quietHours, holidayRegion, vault: {path, mode}|null, roots: string[], engines: string[]|'stub',
 *      isolation: boolean, wsl: boolean, orchestratorUrl?, runnerToken?, machineId?, pushContact, vapid?: {publicKey, privateKey} }
 */
export function buildEnv(a, old = {}) {
  const env = {};
  const id = a.machineId ?? old.MACHINE_ID ?? machineId();
  const win = a.platform === 'win32';
  if (a.profile !== 'runner') {
    env.APP_TOKEN = old.APP_TOKEN ?? token();
    env.SECRETS_KEY = old.SECRETS_KEY ?? randomBytes(32).toString('base64');
    let tokens = {};
    try {
      tokens = JSON.parse(old.RUNNER_TOKENS ?? '{}');
    } catch {}
    tokens[id] ??= token();
    env.RUNNER_TOKENS = JSON.stringify(tokens);
    if (old.DEVICE_TOKENS) env.DEVICE_TOKENS = old.DEVICE_TOKENS;
    env.HOST = '127.0.0.1';
    env.PORT = String(a.port);
    if (old.VAPID_PUBLIC_KEY && old.VAPID_PRIVATE_KEY) Object.assign(env, { VAPID_PUBLIC_KEY: old.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: old.VAPID_PRIVATE_KEY });
    else if (a.vapid) Object.assign(env, { VAPID_PUBLIC_KEY: a.vapid.publicKey, VAPID_PRIVATE_KEY: a.vapid.privateKey });
    if (env.VAPID_PUBLIC_KEY) env.VAPID_SUBJECT = a.pushContact ?? old.VAPID_SUBJECT ?? 'mailto:you@example.com';
    env.USER_TZ = a.tz;
    env.QUIET_HOURS = a.quietHours ?? '23:00-08:00';
    if (a.holidayRegion) env.HOLIDAY_REGION = a.holidayRegion;
    if (a.vault) Object.assign(env, { VAULT_PATH: a.vault.path, VAULT_MODE: a.vault.mode });
  }
  env.MACHINE_ID = id;
  if (a.profile === 'runner') {
    const t = a.runnerToken ?? old.RUNNER_TOKEN;
    const u = a.orchestratorUrl ?? old.ORCHESTRATOR_URL;
    if (t) env.RUNNER_TOKEN = t;
    if (u) env.ORCHESTRATOR_URL = u;
  }
  env.RUNNER_ROOTS = a.roots.join(win ? ';' : ':');
  if (a.engines === 'stub') env.KITYZ_RUNNER = 'fake';
  else env.RUNNER_ENGINES = a.engines.join(',');
  // изоляция: Windows — WSL-дистрибутив; Linux — отдельный пользователь (сервисы systemd); отказ — флаг для баннера
  if (win && a.isolation && a.wsl) {
    env.RUNNER_EXECUTOR = 'wsl';
    env.WSL_MOUNTS = JSON.stringify(Object.fromEntries(a.roots.map((r) => [r, `/src/${path.win32.basename(r).replace(/[^\w.-]/g, '-')}`])));
  } else env.RUNNER_EXECUTOR = 'local';
  if (!a.isolation || (win && !a.wsl)) env.KITYZ_UNISOLATED = '1';
  return env;
}

/** Linux, сервисы systemd: .env → orchestrator.env и runner.env (то, что ждёт scripts/deploy/server-setup.sh). */
export function splitForServices(env, agentHome = '/home/kityz-agent') {
  const RUNNER = new Set(['MACHINE_ID', 'RUNNER_ROOTS', 'RUNNER_ENGINES', 'RUNNER_EXECUTOR', 'WSL_MOUNTS', 'KITYZ_RUNNER', 'KITYZ_UNISOLATED', 'RUNNER_TOKEN', 'ORCHESTRATOR_URL']);
  const orchestrator = Object.fromEntries(Object.entries(env).filter(([k]) => !RUNNER.has(k)));
  // vault в домашней папке оркестратору (ProtectHome) не виден — подключить потом, docs/VAULT.md
  if (orchestrator.VAULT_PATH?.startsWith('/home/')) delete orchestrator.VAULT_PATH, delete orchestrator.VAULT_MODE;
  const tokens = JSON.parse(env.RUNNER_TOKENS ?? '{}');
  const runner = { MACHINE_ID: env.MACHINE_ID, RUNNER_TOKEN: tokens[env.MACHINE_ID], RUNNER_ROOTS: `${agentHome}/src`, ...(env.RUNNER_ENGINES && { RUNNER_ENGINES: env.RUNNER_ENGINES }) };
  return { orchestrator, runner };
}

// ---------- проверки ----------
const has = (cmd) => spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' }).status === 0;
const portFree = (port) =>
  new Promise((resolve) => {
    const s = net.createServer().once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
export function wslReady(run = spawnSync) {
  const r = run('wsl.exe', ['--status'], { encoding: 'utf16le', timeout: 15_000 });
  return r.status === 0;
}

async function checks(o) {
  const out = [];
  const want = Number(fs.readFileSync(path.join(ROOT, '.nvmrc'), 'utf8').trim());
  const node = Number(process.versions.node.split('.')[0]);
  out.push([node >= want, `Node ${process.versions.node} (need ${want}+)`]);
  out.push([has('git'), 'git']);
  if (o.profile !== 'runner') out.push([await portFree(o.port), `port ${o.port} is free`]);
  const engines = ['claude', 'codex'].filter(has);
  out.push([null, engines.length ? `engines found: ${engines.join(', ')}` : 'no claude / codex in PATH — only `npm run demo` and stub engines work until you install and log in to one']);
  const wsl = process.platform === 'win32' && o.wantWsl ? wslReady() : false;
  if (process.platform === 'win32' && o.wantWsl) out.push([wsl ? true : null, wsl ? 'WSL2' : 'WSL2 not ready — agents would run WITHOUT isolation (install: wsl --install --no-distribution, then reboot)']);
  return { lines: out, ok: out.every(([v]) => v !== false), engines, wsl };
}

// ---------- CLI ----------
async function main() {
  const { values: f } = parseArgs({
    options: {
      'non-interactive': { type: 'boolean' }, yes: { type: 'boolean' }, profile: { type: 'string' }, engines: { type: 'string' }, tz: { type: 'string' },
      'quiet-hours': { type: 'string' }, 'holiday-region': { type: 'string' }, vault: { type: 'string' }, isolation: { type: 'string' }, port: { type: 'string' },
      roots: { type: 'string' }, 'orchestrator-url': { type: 'string' }, 'runner-token': { type: 'string' }, 'machine-id': { type: 'string' },
      'push-contact': { type: 'string' }, out: { type: 'string' },
    },
  });
  const auto = !!f['non-interactive'];
  const rl = auto ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q, def, flag) => {
    if (flag !== undefined) return flag;
    if (auto) return def;
    const a = (await rl.question(`${q}${def ? ` [${def}]` : ''}: `)).trim();
    return a || def;
  };
  const yes = async (q, def, flag) => {
    if (flag !== undefined) return /^(y|yes|1|true)$/i.test(flag);
    if (auto) return def;
    const a = (await rl.question(`${q} ${def ? '[Y/n]' : '[y/N]'}: `)).trim();
    return a ? /^y/i.test(a) : def;
  };
  const say = (s = '') => console.log(s);
  const envFile = path.resolve(ROOT, f.out ?? '.env');
  const old = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, 'utf8')) : {};

  say('Kityz setup\n');
  const profile = await ask('Profile — single (everything on this machine) / server / runner (joins another orchestrator)', old.ORCHESTRATOR_URL ? 'runner' : 'single', f.profile);
  if (!['single', 'server', 'runner'].includes(profile)) throw new Error(`unknown profile ${profile}`);
  const port = Number(f.port ?? old.PORT ?? 7420);

  // 1. проверки
  const c = await checks({ profile, port, wantWsl: f.isolation === undefined || /^y/i.test(f.isolation) });
  for (const [v, text] of c.lines) say(`${v === true ? '  ok ' : v === false ? '  !! ' : '  -- '}${text}`);
  if (!c.ok) throw new Error('fix the items marked !! and run setup again');
  say();

  // 2–4. настройки
  const sysTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const tz = await ask('Time zone (IANA)', old.USER_TZ ?? sysTz, f.tz);
  const quietHours = profile === 'runner' ? '' : await ask('Quiet hours (HH:MM-HH:MM, "-" for none)', old.QUIET_HOURS ?? '23:00-08:00', f['quiet-hours']);
  const holidayRegion = profile === 'runner' ? '' : await ask('Public holidays for deadlines: empty, DE or DE-<state> (DE-BY, DE-NW, …)', old.HOLIDAY_REGION ?? '', f['holiday-region']);
  const defRoot = path.join(os.homedir(), 'kityz-projects');
  const roots = (await ask('Folders agents may work in (comma-separated)', old.RUNNER_ROOTS?.split(/[;:](?![\\/])/).join(',') ?? defRoot, f.roots)).split(',').map((s) => path.resolve(s.trim())).filter(Boolean);
  for (const r of roots) fs.mkdirSync(r, { recursive: true });
  const engines = f.engines === 'stub' ? 'stub' : (f.engines?.split(',') ?? (c.engines.length ? c.engines : ['claude', 'codex']));
  let orchestratorUrl, runnerToken;
  if (profile === 'runner') {
    orchestratorUrl = await ask('Orchestrator URL (wss://<server>/runner)', old.ORCHESTRATOR_URL, f['orchestrator-url']);
    runnerToken = await ask('Runner token (from the orchestrator: RUNNER_TOKENS)', old.RUNNER_TOKEN, f['runner-token']);
  }

  // 5. vault
  let vault = null;
  if (profile !== 'runner') {
    const v = await ask('Obsidian vault: path to an existing vault, "example" for a sample vault, or "none"', old.VAULT_PATH ?? 'none', f.vault);
    if (v === 'example') {
      const p = path.join(ROOT, 'data', 'vault');
      if (!fs.existsSync(p)) spawnSync(process.execPath, [path.join(ROOT, 'scripts/create-vault-sandbox.mjs'), p], { stdio: 'ignore' });
      vault = { path: p, mode: 'normal' };
    } else if (v && v !== 'none') {
      if (!fs.existsSync(v)) throw new Error(`vault not found: ${v}`);
      // настоящий vault — сначала только чтение (docs/VAULT.md, Go live)
      vault = { path: path.resolve(v), mode: old.VAULT_PATH === path.resolve(v) ? (old.VAULT_MODE ?? 'readonly') : 'readonly' };
    }
  }

  // 6. изоляция
  say();
  let isolation;
  if (process.platform === 'win32') {
    isolation = await yes('Run agents in an isolated WSL distro (recommended)?', c.wsl, f.isolation);
    if (isolation && !c.wsl) say('  !! WSL2 is not ready: agents run WITHOUT isolation until you install it and run setup again.');
  } else {
    isolation = await yes(`Run agents as a separate user "kityz-agent" with systemd services (recommended, needs sudo)?`, false, f.isolation);
  }
  const vapid = profile === 'runner' || (old.VAPID_PUBLIC_KEY && old.VAPID_PRIVATE_KEY) ? undefined : (await import('web-push')).default.generateVAPIDKeys();
  const pushContact = profile === 'runner' || old.VAPID_SUBJECT ? f['push-contact'] : await ask('Contact for push services (mailto: or https:)', 'mailto:you@example.com', f['push-contact']);

  const env = buildEnv({ profile, platform: process.platform, port, tz, quietHours: quietHours === '-' ? '' : quietHours, holidayRegion, vault, roots, engines, isolation, wsl: c.wsl, orchestratorUrl, runnerToken, machineId: f['machine-id'], pushContact, vapid }, old);

  // запись: существующий .env — только после подтверждения
  const diff = envDiff(old, env);
  if (fs.existsSync(envFile) && diff.length) {
    say(`\n${path.basename(envFile)} exists. Changes:\n${diff.map((d) => `  ${d}`).join('\n')}`);
    const ok = f.yes || (await yes('Write these changes?', false));
    if (!ok) {
      say('Nothing written.');
      rl?.close();
      return 1;
    }
  }
  if (!fs.existsSync(envFile) || diff.length) writeEnvFile(envFile, renderEnv(env));
  say(`\nwrote ${path.relative(ROOT, envFile) || envFile} (only you can read it)`);

  // изоляция на Linux: сервисы systemd через server-setup.sh — команды до выполнения
  if (process.platform !== 'win32' && isolation && profile !== 'runner') {
    const imp = path.join(os.homedir(), 'kityz-import');
    fs.mkdirSync(imp, { recursive: true, mode: 0o700 });
    const s = splitForServices(env);
    writeEnvFile(path.join(imp, 'orchestrator.env'), renderEnv(s.orchestrator));
    writeEnvFile(path.join(imp, 'runner.env'), renderEnv(s.runner));
    const cmd = `sudo NODE=${process.execPath} SOURCE_DIR=${ROOT} bash ${path.join(ROOT, 'scripts/deploy/server-setup.sh')}`;
    say(`\nThis creates the users kityz (orchestrator) and kityz-agent (agents), systemd services and a nightly backup:\n  ${cmd}`);
    if (await yes('Run it now?', false)) spawnSync('bash', ['-c', cmd], { stdio: 'inherit' });
    else say('Run it later; until then `npm start` runs agents as you, WITHOUT isolation.');
  }
  if (process.platform === 'win32' && env.RUNNER_EXECUTOR === 'wsl') {
    const cmd = 'powershell -ExecutionPolicy Bypass -File scripts\\wsl\\setup.ps1';
    say(`\nThe isolated WSL distro for agents is prepared by:\n  ${cmd}`);
    if (await yes('Run it now?', true)) spawnSync('powershell', ['-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts/wsl/setup.ps1')], { stdio: 'inherit' });
  }

  // 7–8. опции и итог
  say(`\nDone.${env.KITYZ_UNISOLATED ? '\n\n  !! Agents run WITHOUT isolation: they can read and change everything your user can. The app shows a banner until this is fixed.' : ''}

  Start:        npm start
  Open:         http://127.0.0.1:${port}  (paste APP_TOKEN from ${path.basename(envFile)})
  Phone (PWA + push) needs HTTPS: tailscale serve --bg --https=8443 http://127.0.0.1:${port}  — see docs/INSTALL.md
  Update:       git pull && npm ci && npm start
  Optional (off by default, see docs/INSTALL.md):
    voice           node scripts/whisper/setup.mjs
    robot browser   sudo bash scripts/deploy/browser-setup.sh   (server, after the systemd services)
    server health   included in scripts/deploy/server-setup.sh
    calendars       Life → Calendar → Calendars (iCal links)`);
  rl?.close();
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`setup: ${e.message}`);
      process.exit(1);
    },
  );
}
