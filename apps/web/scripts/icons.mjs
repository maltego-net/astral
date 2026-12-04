// Иконки приложения из капли: public/favicon.svg (капля выглядывает из нижнего края тёмной плитки) — она же источник
// для PNG; scripts/mark.svg — капля целиком на прозрачном (maskable, стартовые экраны), scripts/badge.svg — белый силуэт
// для значка уведомлений. Растр — через Chromium из Playwright (уже в devDependencies).
// Запуск: node apps/web/scripts/icons.mjs → apps/web/public/. Иконки десктопа потом: npm run icons -w apps/desktop.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const WEB = path.resolve(import.meta.dirname, '..');
const OUT = path.join(WEB, 'public');
export const BG = '#0e0d0c';
/** Стартовые экраны iOS: физические px и CSS px + DPR для media-запроса в index.html. */
export const STARTUP = [
  [1320, 2868, 440, 956, 3],
  [1290, 2796, 430, 932, 3],
  [1206, 2622, 402, 874, 3],
  [1179, 2556, 393, 852, 3],
  [1170, 2532, 390, 844, 3],
  [1284, 2778, 428, 926, 3],
  [1125, 2436, 375, 812, 3],
  [1242, 2688, 414, 896, 3],
  [828, 1792, 414, 896, 2],
  [750, 1334, 375, 667, 2],
];

const uri = (file) => `data:image/svg+xml;base64,${fs.readFileSync(file).toString('base64')}`;
const icon = uri(path.join(OUT, 'favicon.svg'));
const mark = uri(path.join(WEB, 'scripts/mark.svg'));
const badge = uri(path.join(WEB, 'scripts/badge.svg'));

// [файл, ширина, высота, картинка, доля короткой стороны, фон (null — прозрачный)]
const JOBS = [
  ['icon-192.png', 192, 192, icon, 1, BG],
  ['icon-512.png', 512, 512, icon, 1, BG],
  // maskable: всё внутри круга 80 % (Android режет по кругу или скруглённому квадрату)
  ['icon-maskable-512.png', 512, 512, mark, 0.62, BG],
  ['apple-touch-icon.png', 180, 180, icon, 1, BG],
  ['favicon-32.png', 32, 32, icon, 1, BG],
  ['badge-96.png', 96, 96, badge, 0.9, null],
  ...STARTUP.map(([w, h]) => [`startup-${w}x${h}.png`, w, h, mark, 0.3, BG]),
];
// apple-touch-icon и стартовые экраны — без альфа-канала: iOS заливает прозрачное чёрным
const opaque = (name) => name === 'apple-touch-icon.png' || name.startsWith('startup-');

export async function build() {
  const browser = await chromium.launch();
  try {
    for (const [name, w, h, src, fit, bg] of JOBS) {
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      const s = Math.round(Math.min(w, h) * fit);
      await page.setContent(`<body style="margin:0;width:${w}px;height:${h}px;display:grid;place-items:center;background:${bg ?? 'transparent'}"><img src="${src}" width="${s}" height="${s}"></body>`);
      await page.locator('img').evaluate((img) => img.decode());
      const png = PNG.sync.read(await page.screenshot({ omitBackground: !bg }));
      await page.close();
      fs.writeFileSync(path.join(OUT, name), PNG.sync.write(png, { colorType: opaque(name) ? 2 : 6 }));
    }
  } finally {
    await browser.close();
  }
  return JOBS.map(([name]) => name);
}

if (import.meta.main) console.log(`icons: ${(await build()).length} files in apps/web/public`);
