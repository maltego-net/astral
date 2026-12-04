// Ни одного личного следа в публикуемых текстах (4.7, 6.6): общие правила личного сканера (config/scan-generic.yaml) —
// IP, tailnet, пути, телефоны, IBAN, почта; личный чёрный список — если есть (~/.config/kityz/personal-blocklist.txt).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
// @ts-expect-error — .mjs без типов
import { defaultBlocklist, loadBlocklist, loadExceptions, loadGeneric, scanText } from '../../../scripts/scan-personal.mjs';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const rules = [...loadGeneric(), ...(fs.existsSync(defaultBlocklist()) ? loadBlocklist(defaultBlocklist()) : [])];
const exceptions = loadExceptions();
const walk = (dir: string): string[] =>
  fs.existsSync(path.join(ROOT, dir))
    ? fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' }).map((f) => `${dir}/${f.replaceAll('\\', '/')}`).filter((f) => fs.statSync(path.join(ROOT, f)).isFile())
    : [];
const FILES = ['README.md', 'apps/web/src/demo/demo.ts', '.env.example', 'docs/ARCHITECTURE.md', 'docs/INSTALL.md', 'docs/CONFIG.md', 'docs/SECURITY-MODEL.md', ...walk('agents.example')].filter((f) =>
  fs.existsSync(path.join(ROOT, f)),
);

describe('приватность', () => {
  it.each(FILES)('%s без личных данных', (file) => {
    const hits = scanText(fs.readFileSync(path.join(ROOT, file), 'utf8'), file, rules, exceptions) as { line: number; rule: string; personal: boolean; match: string }[];
    expect(hits.map((h) => `${file}:${h.line} ${h.rule} ${h.personal ? '' : h.match}`)).toEqual([]);
  });
});
