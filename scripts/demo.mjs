#!/usr/bin/env node
// npm run demo (6.6): весь интерфейс на выдуманных данных — без .env, без CLI движков, без моего vault, без сети.
// Временная папка: БД (90 дней Activity), демо-vault, токены. Оркестратор + демо-раннер (события вместо CLI) + сценарий:
// задачи создаются и идут по доске, агенты просят одобрения и предлагают память, одобрения нажимаются сами.
// Ctrl+C — всё останавливается, временная папка удаляется.
//   npm run demo [-- --port 7420] [--no-open] [--every 12] [--keep]
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@kityz/core';
import { seedDemoActivity } from '../apps/orchestrator/scripts/demo-activity.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: opt } = parseArgs({ options: { port: { type: 'string' }, 'no-open': { type: 'boolean' }, every: { type: 'string', default: '12' }, keep: { type: 'boolean' } } });
const EVERY = Math.max(3, Number(opt.every) || 12) * 1000;
const say = (s) => console.log(`[demo] ${s}`);

// ---------- временная папка и уборка ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-demo-'));
const children = [];
const timers = [];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const t of timers) clearInterval(t);
  for (const c of children) if (c.exitCode === null) c.kill();
  // Windows держит файлы БД, пока процесс не вышел — пара попыток
  setTimeout(() => {
    if (!opt.keep) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    say(opt.keep ? `kept ${tmp}` : 'stopped, temporary files removed');
    process.exit(code);
  }, 500);
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
// тесты (и Windows, где kill() не даёт SIGINT): остановка по IPC
process.on('message', (m) => m === 'stop' && stop(0));

const freePort = (want) =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => (want ? freePort(0).then(resolve) : resolve(0)));
    s.listen(want, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

// ---------- подготовка ----------
if (!fs.existsSync(path.join(ROOT, 'apps/web/dist/index.html'))) {
  say('building the web app (once)…');
  const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:web'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) stop(1);
}
const db = path.join(tmp, 'kityz.db');
await seedDemoActivity(db);
const vault = path.join(tmp, 'vault');
spawnSync(process.execPath, [path.join(ROOT, 'scripts/create-vault-sandbox.mjs'), vault], { cwd: tmp, stdio: 'ignore' });
const repo = path.join(tmp, 'repos', 'acme-web');
fs.mkdirSync(repo, { recursive: true });

const APP_TOKEN = randomBytes(32).toString('base64url');
const RUNNER_TOKEN = randomBytes(32).toString('base64url');
const PORT = await freePort(Number(opt.port ?? 7420));
const BASE = `http://127.0.0.1:${PORT}`;

// окружение с нуля: ни .env, ни переменные моей оболочки (VAULT_PATH и т. п.) в демо не попадают
const pick = (keys) => Object.fromEntries(keys.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
const env = {
  ...pick(['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG']),
  KITYZ_DEMO: '1',
  APP_TOKEN,
  RUNNER_TOKENS: JSON.stringify({ 'demo-pc': RUNNER_TOKEN }),
  DB_PATH: db,
  VAULT_PATH: vault,
  HOST: '127.0.0.1',
  PORT: String(PORT),
};
const orch = spawn(process.execPath, ['apps/orchestrator/src/main.ts'], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'pipe'] });
children.push(orch);
let errText = '';
orch.stderr.on('data', (d) => (errText += d));
orch.on('exit', (code) => {
  if (stopping) return;
  console.error(`[demo] the orchestrator stopped (${code}):\n${errText.slice(-2000)}`);
  stop(1);
});

const call = async (method, p, body) => {
  const r = await fetch(`${BASE}/api${p}`, { method, headers: { authorization: `Bearer ${APP_TOKEN}`, ...(body && { 'content-type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }) });
  return r.ok ? r.json().catch(() => null) : null;
};
for (let i = 0; ; i++) {
  if ((await fetch(`${BASE}/api/health`).catch(() => null))?.ok) break;
  if (i > 150) {
    console.error(`[demo] the orchestrator did not start:\n${errText.slice(-2000)}`);
    stop(1);
  }
  await new Promise((r) => setTimeout(r, 200));
}

// ---------- демо-раннер: события вместо CLI ----------
const FILES = ['src/settings/Theme.tsx', 'src/auth/session.ts', 'src/api/client.ts', 'src/stats/median.ts', 'README.md', 'src/ui/Button.tsx'];
const MEMORY = ['acme-web uses vitest; run `npm test` before committing', 'The design system lives in src/ui — reuse Button and Card', 'API errors are { error: string } with an HTTP code'];
const pickOne = (a) => a[Math.floor(Math.random() * a.length)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mcp = (token, tool, args) =>
  fetch(`${BASE}/api/mcp/${tool}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(args) }).catch(() => null);

function runner() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/runner`, { headers: { Authorization: `Bearer ${RUNNER_TOKEN}` } });
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, machineId: 'demo-pc', name: 'Demo PC', platform: process.platform, roots: [path.dirname(repo)], engines: ['claude', 'codex'] })));
  ws.on('message', async (data) => {
    const m = JSON.parse(data.toString());
    const send = (x) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(x));
    if (m.type === 'ping') return send({ type: 'pong', nonce: m.nonce });
    if (m.type === 'job.cancel') return send({ type: 'job.finished', jobId: m.jobId, status: 'cancelled' });
    if (m.type !== 'job.start') return;
    let seq = 0;
    const ev = (event) => send({ type: 'job.event', jobId: m.jobId, seq: seq++, at: new Date().toISOString(), event });
    const steps = [{ type: 'started' }, { type: 'thinking' }, { type: 'reading', path: pickOne(FILES) }, { type: 'editing', path: pickOne(FILES) }, { type: 'running', command: 'npm test' }];
    for (const s of steps) {
      ev(s);
      await sleep(2500 + Math.random() * 2500);
      if (stopping) return;
    }
    if (m.mcpToken && Math.random() < 0.5) await mcp(m.mcpToken, 'request_approval', { action: 'Add a dev dependency', details: 'npm install -D @testing-library/react — needed for the new component tests' });
    if (m.mcpToken && Math.random() < 0.4) await mcp(m.mcpToken, 'remember', { note: pickOne(MEMORY) });
    await sleep(3000);
    ev({ type: 'usage', input: 4000 + Math.floor(Math.random() * 30000), output: 800 + Math.floor(Math.random() * 4000) });
    ev({ type: 'done', summary: 'Done: changed 2 files, tests pass (demo).' });
    send({ type: 'job.finished', jobId: m.jobId, status: 'done', summary: 'Done: changed 2 files, tests pass (demo).' });
  });
  ws.on('close', () => !stopping && setTimeout(runner, 2000));
  ws.on('error', () => {});
}
runner();

// ---------- сценарий ----------
const TITLES = [
  ['dev', 'Add median() to stats'],
  ['dev', 'Fix the flaky date test'],
  ['design', 'Dark mode toggle in settings'],
  ['design', 'Empty state for the inbox'],
  ['sec', 'Audit session cookies'],
  ['dev', 'Retry failed API calls once'],
  ['design', 'Tidy the mobile header'],
];
let n = 0;
async function tick() {
  const tasks = (await call('GET', '/tasks')) ?? [];
  const active = tasks.filter((t) => t.status === 'in_progress' || (t.status === 'backlog' && t.target?.machineId === 'demo-pc'));
  if (active.length < 3) {
    const [assignee, title] = TITLES[n++ % TITLES.length];
    const t = await call('POST', '/tasks', { title, assignee, target: { machineId: 'demo-pc', repoPath: repo } });
    if (t) await call('POST', `/tasks/${t.id}/run`, {});
  }
  // одобрения «нажимаю я»: через ~6 с
  for (const a of (await call('GET', '/approvals?status=pending')) ?? []) {
    if (Date.now() - Date.parse(a.createdAt) < 6000) continue;
    await call('POST', `/approvals/${a.id}/decide`, { decision: Math.random() < 0.85 ? 'approve' : 'deny', ...(a.detailsHash && { expectHash: a.detailsHash }) });
  }
  // ревью → готово
  for (const t of tasks.filter((x) => x.status === 'review' && Date.now() - Date.parse(x.updatedAt) > 15000)) await call('PATCH', `/tasks/${t.id}`, { status: 'done' });
}
timers.push(setInterval(() => void tick().catch(() => {}), EVERY));
void tick();

const url = `${BASE}/?token=${APP_TOKEN}#/team`;
say(`Kityz demo is running — data is made up, nothing leaves this machine.`);
say(`open ${url}`);
say(`Ctrl+C stops it and deletes the temporary files (${tmp}).`);
if (!opt['no-open']) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replaceAll('&', '^&')]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}
