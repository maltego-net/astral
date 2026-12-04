// npm start (6.6): профиль single на заглушках — оркестратор отвечает, поддельный раннер онлайн; stop — оба остановлены.
// Оркестратор нарочно медленный (как под нагрузкой полного прогона): раннер должен дождаться его порта, а не упасть.
import { describe, expect, it } from 'vitest';
import { fork, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '../..');

describe('npm start', () => {
  it('setup --engines stub → start с медленным оркестратором: /health, машина онлайн; stop', { timeout: 120_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-start-'));
    const file = path.join(dir, '.env');
    const port = 47_000 + Math.floor(Math.random() * 900);
    const s = spawnSync(process.execPath, [path.join(ROOT, 'scripts/setup.mjs'), '--non-interactive', '--profile', 'single', '--engines', 'stub', '--isolation', 'no', '--port', String(port), '--roots', path.join(dir, 'p'), '--out', file], { cwd: ROOT, encoding: 'utf8' });
    expect(s.status, s.stderr).toBe(0);
    fs.appendFileSync(file, `DB_PATH=${path.join(dir, 'kityz.db').replaceAll('\\', '/')}\n`);
    const token = /^APP_TOKEN=(.*)$/m.exec(fs.readFileSync(file, 'utf8'))![1]!;
    // оркестратор (и только он) стартует на 2.5 с позже — дольше прежней паузы перед раннером
    const slow = path.join(dir, 'slow-orchestrator.mjs');
    fs.writeFileSync(slow, "if (process.argv[1]?.endsWith('main.ts')) await new Promise((r) => setTimeout(r, 2500));\n");
    const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(slow).href}`.trim() };
    const child = fork(path.join(ROOT, 'scripts/start.mjs'), ['--config', file], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    const exited = new Promise((r) => child.on('exit', r));
    try {
      const get = async (p: string) => (await fetch(`http://127.0.0.1:${port}/api${p}`, { headers: { authorization: `Bearer ${token}` } }).catch(() => null))?.json();
      await expect.poll(async () => (await get('/health'))?.ok, { timeout: 60_000, interval: 300 }).toBe(true);
      expect(await get('/version')).toMatchObject({ unisolated: true });
      await expect.poll(async () => ((await get('/machines')) ?? []).some((m: { online: boolean }) => m.online), { timeout: 20_000 }).toBe(true);
    } finally {
      child.send('stop');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
      if (child.exitCode === null) child.kill();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
