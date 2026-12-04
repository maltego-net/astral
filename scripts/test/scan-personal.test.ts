// Личный сканер (6.6): исключения строгие, транслитерация, метаданные медиа.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error — .mjs без типов
import { loadBlocklist, loadExceptions, loadGeneric, mediaMeta, scanText, scanTree, transliterate } from '../scan-personal.mjs';

const tmp = (name: string, text: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-'));
  fs.writeFileSync(path.join(dir, name), text);
  return path.join(dir, name);
};

describe('scan-personal', () => {
  const generic = loadGeneric();

  it('общие правила: tailnet-IP, путь, IBAN, телефон, почта — да; CIDR, доки-IP, example.com — нет', () => {
    const hits = scanText('a 100.90.1.1 b C:\\Users\\x DE89 3704 0044 0532 0130 00 +49 151 23456789 me@mail.de', 'f', generic).map((f: { rule: string }) => f.rule);
    expect(hits.sort()).toEqual(['abs-path-windows', 'email', 'iban', 'ipv4', 'phone']);
    expect(scanText('10.0.0.0/8 192.0.2.7 127.0.0.1 x@example.com git@github.com', 'f', generic)).toEqual([]);
  });

  it('исключение без причины — ошибка; срабатывает только на точный путь и строку', () => {
    expect(() => loadExceptions(tmp('e.yaml', 'exceptions:\n  - path: a\n    match: b\n'))).toThrow(/reason/);
    const ex = loadExceptions(tmp('e.yaml', 'exceptions:\n  - path: LICENSE\n    match: 10.1.2.3\n    reason: тест\n'));
    expect(scanText('10.1.2.3', 'LICENSE', generic, ex)).toEqual([]);
    expect(scanText('10.1.2.3', 'README.md', generic, ex)).toHaveLength(1);
    expect(scanText('10.1.2.4', 'LICENSE', generic, ex)).toHaveLength(1);
  });

  it('чёрный список: регистр, транслитерация в обе стороны, граница слова для кириллицы', () => {
    expect(transliterate('Shevchenko')).toBe('шевченко');
    expect(transliterate('Шевченко')).toBe('shevchenko');
    const bl = loadBlocklist(tmp('bl.txt', '# коммент\nShevchenko\nИван Петров\n'));
    const rules = (t: string) => scanText(t, 'f', bl).map((f: { rule: string }) => f.rule);
    expect(rules('SHEVCHENKO')).toEqual(['blocklist#1']);
    expect(rules('пишет Шевченко')).toEqual(['blocklist#1']);
    expect(rules('ivan_petrov')).toEqual(['blocklist#2']);
    expect(rules('Шевченковский')).toEqual([]);
  });

  it('метаданные: PNG tEXt и имя файла находятся', () => {
    const chunk = (type: string, data: Buffer) => {
      const b = Buffer.alloc(12 + data.length);
      b.writeUInt32BE(data.length, 0);
      b.write(type, 4, 'latin1');
      data.copy(b, 8);
      return b;
    };
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', Buffer.alloc(13)), chunk('tEXt', Buffer.from('Author\0me')), chunk('IEND', Buffer.alloc(0))]);
    expect(mediaMeta(png, '.png')).toEqual(['PNG tEXt']);
    const dir = path.dirname(tmp('100.90.1.1.txt', 'ok'));
    expect(scanTree(dir, { rules: generic }).map((f: { rule: string; line: number }) => `${f.rule}:${f.line}`)).toEqual(['ipv4:0']);
  });
});
