// npm run media (шаг 4.7): GIF для README из демо-режима. Кадры — скриншоты по остановленному времени (12 fps, как клипы),
// а не видео браузера: у видео «плывут» пиксели. gifenc: палитра на кадр, без дизеринга, бесконечный цикл.
// Нужен dev-сервер веба (vite) — скрипт поднимает его сам, если не запущен.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import gifenc from 'gifenc';
import { PNG } from 'pngjs';

const { GIFEncoder, quantize, applyPalette } = gifenc;
const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'docs/media');
const BASE = 'http://127.0.0.1:5173';
const FPS = 12;
const MAX_BYTES = 3 * 1024 * 1024;

const SCENES = [
  { name: 'crew', size: [960, 600], seconds: 7 },
  { name: 'celebrate', size: [960, 600], seconds: 9 },
  { name: 'approve', size: [390, 844], seconds: 6, hash: '#/approvals', act: approve },
  { name: 'drop', size: [960, 600], seconds: 7, act: drop },
  // этап 5: бриф в Today и заметка (слэш-меню, [[ ) — на телефоне
  { name: 'brief', size: [390, 844], seconds: 4, hash: '#/reminders' },
  { name: 'notes', size: [390, 844], seconds: 8, hash: `#/notes/${encodeURIComponent('Career/Projects/Kityz roadmap.md')}`, act: notes },
  // 5.6–5.7: срок от Dave → Accept; неделя денег и карточка чека Bob
  { name: 'dave', size: [390, 844], seconds: 5, hash: '#/approvals', act: dave },
  { name: 'money', size: [390, 844], seconds: 5, hash: '#/money' },
];

async function up() {
  try {
    await fetch(BASE);
    return null;
  } catch {}
  const p = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'dev', '-w', 'apps/web'], { cwd: ROOT, stdio: 'ignore', shell: process.platform === 'win32' });
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      await fetch(BASE);
      return p;
    } catch {}
  }
  throw new Error('vite dev server did not start');
}

/** Шаг кадра 83 мс: действие в момент ms срабатывает на кадре, который его накрывает. */
const hit = (t, ms) => t <= ms && ms < t + Math.round(1000 / FPS);
const advance = (page, ms) => page.evaluate((m) => window.__demo.advance(m), ms);
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 20)))));

/** Сцена approve: в вебе пилюли больше нет (только на десктопе) — Inbox: карточка разрешения Kevin → Allow once. */
async function approve(page, t) {
  if (hit(t, 2_500)) await page.getByRole('button', { name: 'Allow once' }).first().click({ timeout: 3_000 });
}

/** Сцена drop: файл тащат над окном → коты-цели → бросок на Kevin → composer → Send → «Delivered». */
async function drop(page, t) {
  if (hit(t, 800))
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['%PDF-1.4 demo'], 'brief.pdf', { type: 'application/pdf' }));
      window.__dt = dt;
      window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
    });
  if (hit(t, 1_800))
    await page.evaluate(() => {
      const kevin = [...document.querySelectorAll('.drop-cat')].find((el) => el.textContent?.includes('Kevin'));
      kevin?.dispatchEvent(new DragEvent('dragenter', { dataTransfer: window.__dt, bubbles: true }));
    });
  if (hit(t, 2_500))
    await page.evaluate(() => {
      const kevin = [...document.querySelectorAll('.drop-cat')].find((el) => el.textContent?.includes('Kevin'));
      kevin?.dispatchEvent(new DragEvent('drop', { dataTransfer: window.__dt, bubbles: true, cancelable: true }));
    });
  if (hit(t, 4_500)) await page.locator('.composer textarea').fill('Summarise the brief for the settings page');
  if (hit(t, 5_250)) await page.getByRole('button', { name: 'Send' }).click();
}

/** Сцена notes: новая строка → «/to» → To-do → текст и [[ → Weekly plan. */
async function notes(page, t) {
  if (hit(t, 700)) {
    await page.locator('.cm-line').last().click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
  }
  if (hit(t, 1_400)) await page.keyboard.type('/to');
  if (hit(t, 3_000)) await page.keyboard.press('Enter');
  if (hit(t, 3_600)) await page.keyboard.type('Plan the week [[Wee');
  if (hit(t, 5_400)) await page.keyboard.press('Enter');
}

async function dave(page, t) {
  if (hit(t, 3_000)) await page.getByRole('button', { name: 'Accept', exact: true }).first().click();
}

async function record(browser, s) {
  const [w, h] = s.size;
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1, reducedMotion: 'no-preference' });
  await page.goto(`${BASE}/?demo=${s.name}${s.hash ?? '#/team'}`);
  await page.waitForSelector('.app');
  await page.waitForTimeout(1_500); // ленивые слои листов
  const step = Math.round(1000 / FPS);
  const frames = [];
  for (let t = 0; t < s.seconds * 1000; t += step) {
    // шаг сцены не нашёл кнопку — предупреждение, а не обрыв всего прогона
    await s.act?.(page, t)?.catch((e) => console.warn(`${s.name}: ${e.message.split(/\r?\n/)[0]}`));
    await advance(page, step);
    await settle(page);
    frames.push(PNG.sync.read(await page.screenshot({ type: 'png' })).data);
  }
  // одна палитра на сцену (по выборке всех кадров) + дельта-кадры: неизменившиеся пиксели — прозрачный индекс
  const sample = new Uint8Array(frames.length * Math.ceil((w * h) / 9) * 4);
  let k = 0;
  for (const f of frames) for (let i = 0; i < w * h; i += 9) sample.set(f.subarray(i * 4, i * 4 + 4), k++ * 4);
  const palette = quantize(sample.subarray(0, k * 4), 255, { format: 'rgb565' });
  const T = palette.length; // прозрачный — следующий за цветами палитры
  const pal = [...palette, [0, 0, 0]];
  const gif = GIFEncoder();
  let prev = null;
  for (const f of frames) {
    const idx = applyPalette(f, palette, 'rgb565');
    const out = prev ? idx.map((v, i) => (v === prev[i] ? T : v)) : idx;
    gif.writeFrame(out, w, h, { palette: pal, delay: step, repeat: 0, transparent: !!prev, transparentIndex: T, dispose: 1 });
    prev = idx;
  }
  gif.finish();
  const bytes = gif.bytes();
  fs.writeFileSync(path.join(OUT, `${s.name}.gif`), bytes);
  await page.close();
  return bytes.length;
}

fs.mkdirSync(OUT, { recursive: true });
const server = await up();
const browser = await chromium.launch();
try {
  for (const s of SCENES) {
    const n = await record(browser, s);
    console.log(`${s.name}.gif ${(n / 1024 / 1024).toFixed(2)} MB${n > MAX_BYTES ? '  — OVER 3 MB, shorten the scene' : ''}`);
  }
  // hero — первый кадр crew в 2×
  const page = await browser.newPage({ viewport: { width: 960, height: 600 }, deviceScaleFactor: 2 });
  await page.goto(`${BASE}/?demo=crew#/team`);
  await page.waitForSelector('.app');
  await page.waitForTimeout(1_500);
  fs.writeFileSync(path.join(OUT, 'hero.png'), await page.screenshot({ type: 'png' }));
} finally {
  await browser.close();
  server?.kill();
}
