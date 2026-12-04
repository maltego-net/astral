// restore-check.sh: снимок как у offsite.mjs (sqlite → gzip → age) расшифровывается и проверяется локально;
// чужой ключ, битая база и существующий файл — отказ без следов. Нужен age (на Windows и без age — пропуск).
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts/deploy/restore-check.sh');
const hasAge = process.platform !== 'win32' && spawnSync('age', ['--version']).status === 0 && spawnSync('age-keygen', ['--version']).status === 0;

describe.skipIf(!hasAge)('restore-check.sh', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-'));
  const keygen = (name: string) => {
    const key = path.join(dir, name);
    execFileSync('age-keygen', ['-o', key], { stdio: 'pipe' });
    return { key, pub: fs.readFileSync(key, 'utf8').match(/public key: (age1\w+)/)![1]! };
  };
  const owner = keygen('owner.key');
  const encrypt = (plain: Buffer, name: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, execFileSync('age', ['-r', owner.pub], { input: gzipSync(plain) }));
    return file;
  };
  const check = (...args: string[]) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8' });

  it('расшифровывает, проверяет integrity_check, кладёт .db с правами 0600 и ничего не перезаписывает', () => {
    const src = path.join(dir, 'src.db');
    const db = new DatabaseSync(src);
    db.exec("CREATE TABLE tasks (id TEXT); INSERT INTO tasks VALUES ('t1');");
    db.close();
    const snap = encrypt(fs.readFileSync(src), 'kityz-2026-11-04.db.gz.age');
    const r = check(snap, owner.key);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const out = path.join(dir, 'kityz-2026-11-04.db');
    expect(r.stdout).toMatch(/^ok: .*kityz-2026-11-04\.db \(\d+ bytes, integrity_check ok\)/);
    expect(new DatabaseSync(out, { readOnly: true }).prepare('SELECT id FROM tasks').all()).toEqual([{ id: 't1' }]);
    expect(fs.statSync(out).mode & 0o777).toBe(0o600);
    const again = check(snap, owner.key);
    expect(again.status).toBe(1);
    expect(again.stderr).toMatch(/already exists: not overwriting/);
  });

  it('чужой ключ, битая база, не age — отказ, временных файлов не остаётся', () => {
    const snap = encrypt(Buffer.from('this is not an sqlite database, just text'.repeat(40)), 'kityz-2026-11-01.db.gz.age');
    const other = keygen('other.key');
    const wrongKey = check(snap, other.key, path.join(dir, 'a.db'));
    expect(wrongKey.status).not.toBe(0);
    const broken = check(snap, owner.key, path.join(dir, 'b.db'));
    expect(broken.status).toBe(1);
    expect(broken.stderr).toMatch(/integrity_check failed/);
    const plain = path.join(dir, 'plain.db.gz.age');
    fs.writeFileSync(plain, 'not encrypted');
    expect(check(plain, owner.key, path.join(dir, 'c.db')).stderr).toMatch(/not an age file/);
    expect(fs.readdirSync(dir).filter((f) => /^[abc]\.db/.test(f))).toEqual([]);
  });
});
