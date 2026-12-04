// Иконки PWA: размеры как в манифесте, apple-touch-icon без альфы, maskable — знак в безопасном круге 80 %,
// фон — ровно --bg (никакого оранжевого).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';

const PUB = path.resolve(import.meta.dirname, '../public');
const BG = [0x0e, 0x0d, 0x0c];
const read = (name: string) => PNG.sync.read(fs.readFileSync(path.join(PUB, name)));
const colorType = (name: string) => fs.readFileSync(path.join(PUB, name))[25];
const isBg = (p: PNG, x: number, y: number) => {
  const i = (y * p.width + x) * 4;
  return p.data[i] === BG[0] && p.data[i + 1] === BG[1] && p.data[i + 2] === BG[2];
};

describe('иконки PWA', () => {
  it('размеры совпадают с манифестом; any и maskable — отдельные записи', () => {
    const m = JSON.parse(fs.readFileSync(path.join(PUB, 'manifest.webmanifest'), 'utf8')) as { icons: { src: string; sizes: string; purpose: string }[] };
    expect(m.icons.map((i) => i.purpose).sort()).toEqual(['any', 'any', 'maskable']);
    for (const i of m.icons) {
      const [w, h] = i.sizes.split('x').map(Number);
      const p = read(i.src.slice(1));
      expect([p.width, p.height]).toEqual([w, h]);
    }
    expect([read('apple-touch-icon.png').width, read('favicon-32.png').width]).toEqual([180, 32]);
  });

  it('apple-touch-icon и стартовые экраны без альфа-канала (iOS заливает прозрачное чёрным)', () => {
    expect(colorType('apple-touch-icon.png')).toBe(2);
    for (const f of fs.readdirSync(PUB).filter((n) => n.startsWith('startup-'))) expect(colorType(f)).toBe(2);
  });

  it('maskable: всё, что не фон, внутри круга 80 %', () => {
    const p = read('icon-maskable-512.png');
    const r = 0.4 * p.width;
    for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) if (!isBg(p, x, y)) expect(Math.hypot(x + 0.5 - p.width / 2, y + 0.5 - p.height / 2)).toBeLessThanOrEqual(r);
  });

  // капля выглядывает из нижнего края — низ не проверяем
  it('фон — ровно --bg сверху и по бокам', () => {
    for (const name of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) {
      const p = read(name);
      const top = Math.floor(p.width * 0.08);
      const side = Math.floor(p.width * 0.05);
      for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) if (y < top || x < side || x >= p.width - side) expect(isBg(p, x, y)).toBe(true);
    }
  });
});
