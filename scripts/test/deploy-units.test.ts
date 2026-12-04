// Деплой-скрипты (6.6): юниты systemd и sudoers при тех же значениях не меняются (снапшот).
// На Windows — bash из Git for Windows (не WSL: bash.exe из System32 запустил бы дистрибутив).
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const bash = (() => {
  if (process.platform !== 'win32') return 'bash';
  const git = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(); // …/Git/mingw64/libexec/git-core
  const b = path.resolve(git, '../../../bin/bash.exe');
  return fs.existsSync(b) ? b : null;
})();

describe.skipIf(!bash)('деплой-юниты', () => {
  it.each(['server-setup.sh', 'browser-setup.sh'])('%s --units', async (script) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'units-'));
    const env = { ...process.env, DEPLOY_USER: 'deployer', AGENT_USER: 'crew', AGENT_HOME: '/home/crew', NODE: '/usr/bin/node', APP_DIR: '', DATA_DIR: '' };
    execFileSync(bash!, [`scripts/deploy/${script}`, '--units', dir.replaceAll('\\', '/')], { cwd: ROOT, env, encoding: 'utf8' });
    const all = fs.readdirSync(dir).sort().map((f) => `#### ${f}\n${fs.readFileSync(path.join(dir, f), 'utf8')}`).join('\n');
    await expect(all).toMatchFileSnapshot(`__snapshots__/${script}.units`);
  });
});
