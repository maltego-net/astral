// npm run demo (6.6): стартует без .env и без claude / codex в PATH, задачи идут по сценарию, после остановки временных файлов нет.
import { describe, expect, it } from 'vitest';
import { execFileSync, fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
// PATH только с node и git (git нужен демо-vault): движков нет
const gitDir = path.dirname(execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0]!.trim());
const PATH = [path.dirname(process.execPath), gitDir].join(path.delimiter);

describe('npm run demo', () => {
  it('без .env и движков: демо-флаг, раннер онлайн, задачи идут; stop → временная папка удалена', { timeout: 120_000 }, async () => {
    const child = fork(path.join(ROOT, 'scripts/demo.mjs'), ['--no-open', '--port', '0', '--every', '3'], {
      cwd: ROOT,
      env: { PATH, Path: PATH, SystemRoot: process.env.SystemRoot ?? '', TEMP: process.env.TEMP ?? '', TMP: process.env.TMP ?? '', HOME: process.env.HOME ?? '', USERPROFILE: process.env.USERPROFILE ?? '' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (out += d));
    const exited = new Promise<number | null>((r) => child.on('exit', r));
    try {
      await expect.poll(() => /open (http\S+)/.test(out), { timeout: 90_000, interval: 250 }).toBe(true);
      const url = new URL(/open (http\S+)/.exec(out)![1]!);
      const tmp = /\(([^()]*kityz-demo-[^()]*)\)/.exec(out)![1]!;
      expect(fs.existsSync(tmp)).toBe(true);
      const token = url.searchParams.get('token')!;
      const get = async (p: string) => (await fetch(`${url.origin}/api${p}`, { headers: { authorization: `Bearer ${token}` } })).json();
      expect(await get('/version')).toMatchObject({ demo: true });
      await expect.poll(async () => (await get('/machines')).some((m: { id: string; online: boolean }) => m.id === 'demo-pc' && m.online), { timeout: 20_000 }).toBe(true);
      await expect.poll(async () => (await get('/tasks')).some((t: { target?: { machineId: string } | null; status: string }) => t.target?.machineId === 'demo-pc' && t.status !== 'backlog'), { timeout: 30_000 }).toBe(true);
      child.send('stop');
      expect(await exited).toBe(0);
      expect(fs.existsSync(tmp)).toBe(false);
    } finally {
      // мягко: демо гасит оркестратор и убирает папку (жёсткий kill на Windows оставил бы оркестратор жить)
      if (child.exitCode === null) {
        child.send('stop');
        await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
        if (child.exitCode === null) child.kill();
      }
    }
  });
});
