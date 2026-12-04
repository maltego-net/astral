#!/usr/bin/env node
// npm run update (6.7): обновление установки `npm start` — pull, npm ci, бэкап базы, сборка веба. Миграции — при следующем старте.
// Установка с сервисами systemd обновляется scripts/deploy/update.sh (там же бэкап и рестарт).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const win = process.platform === 'win32';
const run = (cmd, args) => execFileSync(win && cmd === 'npm' ? 'npm.cmd' : cmd, args, { cwd: ROOT, stdio: 'inherit', shell: win && cmd === 'npm' });

if (fs.existsSync('/etc/systemd/system/kityz-orchestrator.service')) {
  console.error('Kityz runs as systemd services here: update with `bash scripts/deploy/update.sh` as the deploy user.');
  process.exit(1);
}
run('git', ['pull', '--ff-only']);
run('npm', ['ci', '--no-audit', '--no-fund']);
const env = fs.existsSync(path.join(ROOT, '.env')) ? fs.readFileSync(path.join(ROOT, '.env'), 'utf8') : '';
const db = path.resolve(ROOT, env.match(/^\s*DB_PATH\s*=\s*['"]?([^'"\r\n]+)/m)?.[1] ?? 'data/kityz.db');
if (fs.existsSync(db)) run(process.execPath, ['scripts/deploy/backup.mjs', path.dirname(db), db]);
else console.log(`no database at ${db} yet — nothing to back up`);
if (!env.match(/^\s*ORCHESTRATOR_URL\s*=/m)) run('npm', ['run', 'build:web']);
console.log('\nUpdated. Restart `npm start`: database migrations run on start (backup above). Roll back: see docs/UPGRADING.md.');
