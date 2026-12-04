#!/usr/bin/env node
// CI-смоук установки (6.6): запускает `npm start` (после npm run setup) или `npm run demo`, открывает приложение в Chromium
// и ждёт экран Crew с котами. Выход 0 — всё поднялось и отрисовалось.
//   node scripts/smoke.mjs --start [--port 7420]    |    node scripts/smoke.mjs --demo
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const demo = process.argv.includes('--demo');
const t0 = Date.now();
const child = fork(path.join(ROOT, demo ? 'scripts/demo.mjs' : 'scripts/start.mjs'), demo ? ['--no-open', '--port', '0'] : [], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
let out = '';
child.stdout.on('data', (d) => process.stdout.write((out += d, d)));
child.stderr.on('data', (d) => process.stderr.write(d));
const stop = async (code) => {
  if (child.exitCode === null) {
    child.send('stop');
    await Promise.race([new Promise((r) => child.on('exit', r)), new Promise((r) => setTimeout(r, 8000))]);
    if (child.exitCode === null) child.kill();
  }
  process.exit(code);
};

try {
  let url, token;
  if (demo) {
    for (let i = 0; !/open (http\S+)/.test(out); i++) {
      if (i > 600) throw new Error('demo did not start in 2 min');
      await new Promise((r) => setTimeout(r, 200));
    }
    url = /open (http\S+)/.exec(out)[1];
  } else {
    const env = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    token = /^APP_TOKEN=(.*)$/m.exec(env)[1].replace(/^'|'$/g, '');
    const port = /^PORT=(\d+)/m.exec(env)?.[1] ?? '7420';
    url = `http://127.0.0.1:${port}/#/team`;
    for (let i = 0; ; i++) {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null))?.ok) break;
      if (i > 600) throw new Error('the orchestrator did not answer /health in 2 min');
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  console.log(`[smoke] up after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const browser = await chromium.launch();
  const page = await browser.newPage();
  if (token) await page.addInitScript((t) => localStorage.setItem('kityz.appToken', t), token);
  await page.goto(url);
  await page.getByText('Kevin', { exact: false }).first().waitFor({ timeout: 30_000 });
  if (demo) await page.getByText('Demo — data is made up').waitFor({ timeout: 10_000 });
  await browser.close();
  console.log(`[smoke] ${demo ? 'demo' : 'start'} ok in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await stop(0);
} catch (e) {
  console.error(`[smoke] FAILED: ${e.message}`);
  await stop(1);
}
