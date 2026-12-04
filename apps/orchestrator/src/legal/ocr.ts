// Локальный OCR сканов (1.0): tesseract (+ pdftoppm для PDF без текста) на машине оркестратора, без сети.
// Нужен, чтобы найти номера на фото и скане и замаскировать их до модели. Нет бинарников или ошибка → null: скан уходит как есть.
// Сервер: apt-get install tesseract-ocr tesseract-ocr-deu poppler-utils (server-setup.sh).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MAX_PAGES = 30;
const opts = { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true };

export type Ocr = (bytes: Uint8Array, kind: 'image' | 'pdf') => Promise<string[] | null>;

/** Текст по страницам; null — OCR недоступен или упал. */
export const tesseractOcr: Ocr = async (bytes, kind) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kityz-ocr-'));
  try {
    const src = path.join(dir, kind === 'pdf' ? 'in.pdf' : 'in.img');
    await fs.promises.writeFile(src, bytes, { mode: 0o600 });
    let images = [src];
    if (kind === 'pdf') {
      await run('pdftoppm', ['-r', '200', '-l', String(MAX_PAGES), '-png', src, path.join(dir, 'p')], opts);
      images = (await fs.promises.readdir(dir)).filter((f) => /^p-\d+\.png$/.test(f)).sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0])).map((f) => path.join(dir, f));
    }
    const pages: string[] = [];
    for (const img of images) pages.push((await run('tesseract', [img, 'stdout', '-l', 'deu+eng'], opts)).stdout);
    return pages.length ? pages : null;
  } catch {
    return null;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
};
