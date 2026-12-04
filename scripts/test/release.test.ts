// 6.7: обещание 1.0 — одна версия во всех пакетах; workflow без pull_request_target и с read-правами по умолчанию.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const dirs = (d: string) => fs.readdirSync(path.join(ROOT, d)).map((x) => `${d}/${x}/package.json`).filter((f) => fs.existsSync(path.join(ROOT, f)));

describe('release', () => {
  it('every package, the desktop crate and the lockfile carry the root version', () => {
    const v = JSON.parse(read('package.json')).version;
    for (const f of [...dirs('apps'), ...dirs('packages')]) expect(JSON.parse(read(f)).version, f).toBe(v);
    expect(read('apps/desktop/src-tauri/Cargo.toml')).toMatch(new RegExp(`^version = "${v}"`, 'm'));
    expect(read('apps/desktop/src-tauri/Cargo.lock')).toMatch(new RegExp(`name = "homecrew-desktop"\nversion = "${v}"`));
    expect(JSON.parse(read('apps/desktop/src-tauri/tauri.conf.json')).version).toBe('../../../package.json');
    expect(JSON.parse(read('package-lock.json')).version).toBe(v);
  });

  it('workflows: no pull_request_target, read-only token by default', () => {
    for (const f of fs.readdirSync(path.join(ROOT, '.github/workflows'))) {
      const s = read(`.github/workflows/${f}`);
      expect(s, f).not.toMatch(/pull_request_target/);
      expect(s, f).toMatch(/^permissions:\n  contents: read$/m);
    }
  });
});
