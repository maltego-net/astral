// Lossless-оптимизация листов (шаг 4.7): перекодировать dist/cats/*/sheet.png в PNG с палитрой, если так меньше.
// Пиксели не меняются (проверяется декодированием). Запуск: npm run sprites:optimize.
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { encodeIndexed } from './placeholder.ts';

const DIST = path.resolve(import.meta.dirname, '../dist');

export function optimizeSheet(file: string): { before: number; after: number } {
  const before = fs.statSync(file).size;
  const png = PNG.sync.read(fs.readFileSync(file));
  const out = encodeIndexed(png);
  const again = PNG.sync.read(out);
  if (!again.data.equals(png.data)) throw new Error(`${file}: re-encoded pixels differ, kept the original`);
  if (out.length < before) fs.writeFileSync(file, out);
  return { before, after: Math.min(before, out.length) };
}

if (import.meta.main)
  for (const dir of ['cats', 'props']) {
    const root = path.join(DIST, dir);
    if (!fs.existsSync(root)) continue;
    for (const f of fs.readdirSync(root, { recursive: true }) as string[]) {
      if (!f.endsWith('.png')) continue;
      const r = optimizeSheet(path.join(root, f));
      console.log(`${dir}/${f}: ${Math.round(r.before / 1024)} KB → ${Math.round(r.after / 1024)} KB`);
    }
  }
