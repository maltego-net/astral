// npm run setup (6.6): .env по схемам, права, повторный запуск без потерь, Windows-ветка, отказ от изоляции, разделение для сервисов.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error — .mjs без типов
import { buildEnv, envDiff, parseEnv, renderEnv, splitForServices, wslReady } from '../setup.mjs';
import { Env as OrchestratorEnv } from '../../apps/orchestrator/src/env.ts';
import { Env as RunnerEnv } from '../../apps/runner/src/env.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-setup-'));
const setup = (args: string[]) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/setup.mjs'), '--non-interactive', ...args], { cwd: ROOT, encoding: 'utf8' });
const base = { profile: 'single', platform: 'linux', port: 7420, tz: 'Europe/Berlin', quietHours: '23:00-08:00', holidayRegion: '', vault: null, roots: ['/home/u/kityz-projects'], engines: ['claude'], isolation: true, wsl: false, machineId: 'box' };

describe('npm run setup', () => {
  it('--non-interactive: .env проходит схемы оркестратора и раннера, только для владельца', () => {
    const dir = tmpDir();
    const file = path.join(dir, '.env');
    const r = setup(['--profile', 'single', '--engines', 'stub', '--isolation', 'no', '--port', '47913', '--tz', 'Europe/Berlin', '--quiet-hours', '-', '--holiday-region', 'DE-BY', '--roots', path.join(dir, 'p'), '--out', file]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const env = parseEnv(fs.readFileSync(file, 'utf8'));
    expect(OrchestratorEnv.safeParse(env).success).toBe(true);
    expect(RunnerEnv.safeParse(env).success).toBe(true);
    expect(env).toMatchObject({ PORT: '47913', HOLIDAY_REGION: 'DE-BY', QUIET_HOURS: '', KITYZ_RUNNER: 'fake', KITYZ_UNISOLATED: '1', RUNNER_EXECUTOR: 'local' });
    expect(OrchestratorEnv.parse(env).QUIET_HOURS).toBe(''); // «без тихих часов», а не значение по умолчанию
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(r.stdout).toMatch(/WITHOUT isolation/);
  });

  it('существующий .env: без --yes не трогается; с --yes — только изменения, токены те же', () => {
    const dir = tmpDir();
    const file = path.join(dir, '.env');
    const args = ['--profile', 'single', '--engines', 'stub', '--isolation', 'no', '--port', '47914', '--roots', path.join(dir, 'p'), '--out', file];
    expect(setup([...args, '--tz', 'Europe/Berlin']).status).toBe(0);
    const before = fs.readFileSync(file, 'utf8');
    const r = setup([...args, '--tz', 'Asia/Tokyo']);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/~ USER_TZ: Europe\/Berlin → Asia\/Tokyo/);
    expect(r.stdout).not.toMatch(parseEnv(before).APP_TOKEN);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(setup([...args, '--tz', 'Asia/Tokyo', '--yes']).status).toBe(0);
    const after = parseEnv(fs.readFileSync(file, 'utf8'));
    expect(after.USER_TZ).toBe('Asia/Tokyo');
    for (const k of ['APP_TOKEN', 'SECRETS_KEY', 'RUNNER_TOKENS', 'VAPID_PRIVATE_KEY']) expect(after[k], k).toBe(parseEnv(before)[k]);
    expect(setup([...args, '--tz', 'Asia/Tokyo']).status).toBe(0); // нечего менять — без вопросов
  });

  it('Windows: WSL готов → изоляция в дистрибутиве; нет WSL → без изоляции и флаг', () => {
    const win = { ...base, platform: 'win32', roots: ['C:\\work\\acme web'] };
    expect(buildEnv({ ...win, wsl: true })).toMatchObject({ RUNNER_EXECUTOR: 'wsl', WSL_MOUNTS: JSON.stringify({ 'C:\\work\\acme web': '/src/acme-web' }), RUNNER_ROOTS: 'C:\\work\\acme web' });
    expect(buildEnv({ ...win, wsl: true }).KITYZ_UNISOLATED).toBeUndefined();
    expect(buildEnv({ ...win, wsl: false })).toMatchObject({ RUNNER_EXECUTOR: 'local', KITYZ_UNISOLATED: '1' });
    expect(wslReady(() => ({ status: 0 }))).toBe(true);
    expect(wslReady(() => ({ status: 1 }))).toBe(false);
    expect(wslReady(() => ({ status: null, error: new Error('ENOENT') }))).toBe(false);
  });

  it('отказ от изоляции → KITYZ_UNISOLATED (баннер); diff прячет секреты', () => {
    expect(buildEnv({ ...base, isolation: false }).KITYZ_UNISOLATED).toBe('1');
    expect(buildEnv(base).KITYZ_UNISOLATED).toBeUndefined();
    const d = envDiff({ APP_TOKEN: 'a'.repeat(40), PORT: '1' }, { APP_TOKEN: 'b'.repeat(40), PORT: '2' }) as string[];
    expect(d).toEqual(['~ APP_TOKEN: ••• → •••', '~ PORT: 1 → 2']);
  });

  it('сервисы systemd: runner.env без секретов оркестратора, корни — у пользователя агентов', () => {
    const env = buildEnv({ ...base, vapid: { publicKey: 'p'.repeat(40), privateKey: 'k'.repeat(40) } });
    const s = splitForServices(env);
    expect(Object.keys(s.runner).sort()).toEqual(['MACHINE_ID', 'RUNNER_ENGINES', 'RUNNER_ROOTS', 'RUNNER_TOKEN']);
    expect(s.runner.RUNNER_ROOTS).toBe('/home/kityz-agent/src');
    expect(s.runner.RUNNER_TOKEN).toBe(JSON.parse(env.RUNNER_TOKENS).box);
    expect(RunnerEnv.safeParse(s.runner).success).toBe(true);
    expect(OrchestratorEnv.safeParse(s.orchestrator).success).toBe(true);
    expect(renderEnv(s.runner)).not.toMatch(/APP_TOKEN|SECRETS_KEY|VAPID_PRIVATE_KEY/);
  });
});
