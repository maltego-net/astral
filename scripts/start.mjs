#!/usr/bin/env node
// npm start (6.6): оркестратор + раннер этой машины из .env, без watch. Ctrl+C — остановить оба.
// Профиль runner (в .env есть ORCHESTRATOR_URL) — только раннер. KITYZ_RUNNER=fake — поддельный раннер (CI, без движков).
// Сервисы systemd (server-setup.sh) запускают то же самое сами — тогда npm start не нужен.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// --config <файл> — другой .env (тесты, несколько установок)
const i = process.argv.indexOf('--config');
const ENV = i > 0 ? path.resolve(process.argv[i + 1]) : path.join(ROOT, '.env');
if (!fs.existsSync(ENV)) {
  console.error('no .env yet: run `npm run setup` first (or `npm run demo` to look around)');
  process.exit(1);
}
const env = Object.fromEntries(
  fs.readFileSync(ENV, 'utf8').split(/\r?\n/).map((l) => l.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].replace(/^'(.*)'$|^"(.*)"$/, '$1$2')]),
);
const runnerOnly = !!env.ORCHESTRATOR_URL;

if (!runnerOnly && !fs.existsSync(path.join(ROOT, 'apps/web/dist/index.html'))) {
  console.log('[start] building the web app (once)…');
  const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:web'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) process.exit(1);
}

const children = [];
function run(name, script) {
  const c = spawn(process.execPath, [`--env-file=${ENV}`, script], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = (d) => process.stdout.write(d.toString().replace(/^(?=.)/gm, `[${name}] `));
  c.stdout.on('data', prefix);
  c.stderr.on('data', prefix);
  c.on('exit', (code) => {
    console.log(`[start] ${name} exited (${code})`);
    stop(code ?? 1);
  });
  children.push(c);
}
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill();
  setTimeout(() => process.exit(code), 300);
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
process.on('message', (m) => m === 'stop' && stop(0));

/**
 * Раннер — когда порт оркестратора уже принимает соединения. Раньше была пауза 1.5 с: под нагрузкой (полный прогон тестов,
 * слабая машина) оркестратор не успевал, поддельный раннер падал на ECONNREFUSED, и npm start останавливал всё.
 */
function whenListening(port, then) {
  if (stopping) return;
  const host = !env.HOST || env.HOST === '0.0.0.0' || env.HOST === '::' ? '127.0.0.1' : env.HOST;
  const s = net.connect({ host, port }, () => (s.destroy(), then()));
  s.on('error', () => setTimeout(() => whenListening(port, then), 200));
}
const runner = () => !stopping && run('runner', env.KITYZ_RUNNER === 'fake' ? 'apps/orchestrator/scripts/fake-runner.ts' : 'apps/runner/src/main.ts');
if (runnerOnly) runner();
else {
  run('orchestrator', 'apps/orchestrator/src/main.ts');
  whenListening(Number(env.PORT ?? 7420), runner);
}
if (!runnerOnly) console.log(`[start] http://127.0.0.1:${env.PORT ?? 7420}  (sign in with APP_TOKEN from .env)  Ctrl+C stops`);
