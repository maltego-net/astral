// Автозаглушки (шаг 4.2): лист для кота, которого ещё не нарисовали. Силуэт из src/base/sit.txt в цветах кота,
// ошейник ключевым цветом, движение — сдвигами одного кадра, в углу метка «?». Чистый JS (pngjs), без нативных модулей.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PNG } from 'pngjs';
import type { Manifest } from './contract.ts';
import { hexRgb } from './runtime/atlas.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
type Coat = Record<string, string>;
interface Palette {
  shared: Coat;
  cats: Record<string, { colors: Coat }>;
}

function baseFrames(): [string[], string[]] {
  const frames = fs
    .readFileSync(path.join(ROOT, 'src/base/sit.txt'), 'utf8')
    .split(/\r?\n\r?\n/)
    .map((f) => f.split(/\r?\n/).filter((l) => l && !l.startsWith('#')))
    .filter((f) => f.length === 32);
  return [frames[0]!, frames[1] ?? frames[0]!];
}

/** Размер листа по контракту: самая широкая строка × (последняя строка + 1). */
export function sheetSize(m: Manifest, catId: string): { width: number; height: number } {
  const clips = [...Object.values(m.clips), m.cats[catId]!.special];
  const fw = (c: { frameSize?: [number, number] | undefined }) => (c.frameSize ?? m.frameSize)[0];
  return {
    width: Math.max(...clips.map((c) => c.frames * fw(c))),
    height: (Math.max(...clips.map((c) => c.row)) + 1) * m.frameSize[1],
  };
}

interface Pose {
  dx?: number;
  dy?: number;
  closed?: boolean;
  dim?: boolean;
  gaze?: string;
  mark?: '!';
}
const bounce = (i: number): Pose => ({ dy: -(i % 2) });
/** Как заглушка «двигается» в каждом клипе — достаточно, чтобы машину состояний было видно в работе. */
function pose(clip: string, i: number, names?: string[]): Pose {
  switch (clip) {
    case 'sit':
      return { dy: i === 3 || i === 4 ? 1 : 0, closed: i === 5 };
    case 'wash':
      return { dx: [0, 1, 0, -1][i % 4]!, closed: i % 4 === 2 };
    case 'yawn':
      return { closed: i >= 2 && i <= 3, dy: i === 2 ? -1 : 0 };
    case 'lie_down':
      return { dy: Math.min(3, Math.floor(i / 2)), closed: i > 5 };
    case 'lie':
      return { dy: 3, closed: true };
    case 'think':
      return { closed: i === 2 };
    case 'read':
      return { closed: i === 3 };
    case 'wait':
      return { ...bounce(i), mark: '!' };
    case 'sleep':
      return { dy: 2, closed: true, dim: true };
    case 'switch':
      return { dx: [0, 1, -1, 1, -1, 1, 0, 0][i] ?? 0 };
    case 'error':
      return { dx: i % 2 ? 1 : -1 };
    case 'done':
      return { dy: -([0, 1, 2, 3, 2, 1, 0, 0][i] ?? 0) };
    case 'gaze': {
      const n = names?.[i] ?? 'center';
      // и глаза, и вся голова на пиксель в сторону взгляда: зона глаз в manifest для 64 px не совпадает с базовой позой 32 px
      return n === 'blink' ? { closed: true } : { gaze: n, dx: n === 'left' ? -1 : n === 'right' ? 1 : 0, dy: n === 'up' ? -1 : n === 'down' ? 1 : 0 };
    }
    case 'type':
    case 'run':
    case 'ready':
    case 'catch':
    case 'carry':
      return bounce(i);
    default:
      return { dx: [0, 1, 0, -1][i % 4]! }; // prey, special
  }
}

/** Глаза для gaze: пиксели зрачка P и блика * в строках 9–10 базовой позы. */
function eyes(grid: string[], gaze: string): string[] {
  const g = grid.map((l) => [...l]);
  for (const y of [9, 10])
    for (let x = 1; x < 31; x++) {
      if (g[y]![x] !== 'P') continue;
      if (gaze === 'left' && (g[y]![x - 1] === '*' || g[y]![x - 1] === 'E')) [g[y]![x - 1], g[y]![x]] = ['P', g[y]![x - 1]!];
      if (gaze === 'up' && y === 10) g[y]![x] = 'E';
      if (gaze === 'down' && y === 9) g[y]![x] = 'E';
      if ((gaze === 'right' || gaze === 'down') && g[y]![x - 1] === '*') g[y]![x - 1] = 'E';
    }
  return g.map((r) => r.join(''));
}

const QUESTION = ['111', '001', '010', '000', '010']; // 3×5, метка «это заглушка»
const BANG = ['1', '1', '1', '0', '1'];

/** Лист-заглушка кота в RGBA. */
export function placeholderSheet(m: Manifest, palette: Palette, catId: string): PNG {
  const { width, height } = sheetSize(m, catId);
  const png = new PNG({ width, height });
  png.data.fill(0);
  const coat = palette.cats[catId]?.colors ?? {};
  const color = (k: string): string | undefined => {
    if (k === 'K') return m.collar.keyColor;
    if (palette.shared[k] && k !== 'K') return palette.shared[k];
    let v = coat[k];
    for (let i = 0; v?.startsWith('@') && i < 4; i++) v = coat[v.slice(1)];
    return v ?? coat.B ?? '#888888';
  };
  const put = (x: number, y: number, rgb: readonly number[]) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    png.data.set([rgb[0]!, rgb[1]!, rgb[2]!, 255], (y * width + x) * 4);
  };
  // базовая поза нарисована в 32 px; при кадре 64 каждый её пиксель — блок k×k (anchor 16,30 → 32,60)
  const k = Math.max(1, Math.round(m.frameSize[1] / 32));
  const block = (x: number, y: number, rgb: readonly number[]) => {
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) put(x + dx, y + dy, rgb);
  };
  const [open, closed] = baseFrames();
  const clips: [string, Manifest['clips'][string]][] = [...Object.entries(m.clips), ['special', m.cats[catId]!.special]];
  for (const [name, clip] of clips) {
    const [fw, fh] = clip.frameSize ?? m.frameSize;
    for (let i = 0; i < clip.frames; i++) {
      const p = pose(name, i, clip.frameNames);
      let grid = p.closed ? closed : open;
      if (p.gaze && p.gaze !== 'center') grid = eyes(grid, p.gaze);
      const ox = i * fw + (fw - 32 * k) / 2 + (p.dx ?? 0) * k;
      const oy = clip.row * fh + (p.dy ?? 0) * k;
      // сдвиг (прыжок, сон) не должен вылезать в соседний кадр или строку листа
      const inFrame = (x: number, y: number) => x >= i * fw && x < (i + 1) * fw && y >= clip.row * fh && y < (clip.row + 1) * fh;
      grid.forEach((line, y) =>
        [...line].forEach((ch, x) => {
          const c = ch === '.' ? undefined : color(ch);
          if (!c || !inFrame(ox + x * k, oy + y * k) || !inFrame(ox + x * k + k - 1, oy + y * k + k - 1)) return;
          const rgb = hexRgb(c);
          // затемнение (сон) не трогает ошейник: перекраска должна сработать
          block(ox + x * k, oy + y * k, p.dim && ch !== 'K' ? rgb.map((v) => Math.round(v * 0.6)) : rgb);
        }),
      );
      const fx = i * fw;
      const fy = clip.row * fh;
      QUESTION.forEach((r, y) => [...r].forEach((b, x) => b === '1' && block(fx + k + x * k, fy + k + y * k, [242, 242, 244])));
      if (p.mark) BANG.forEach((b, y) => b === '1' && block(fx + fw - 4 * k, fy + 2 * k + y * k, [240, 211, 107]));
    }
  }
  return png;
}

/**
 * PNG с палитрой (тип 3) без потерь: у пиксель-арта мало цветов, байт на пиксель вместо четырёх — лист в разы меньше.
 * Больше 256 цветов — обычный RGBA через pngjs.
 */
export function encodeIndexed(png: PNG): Buffer {
  const { width, height, data } = png;
  const index = new Map<number, number>([[0, 0]]); // 0 — прозрачный
  const px = new Uint8Array(width * height);
  for (let i = 0; i < px.length; i++) {
    const a = data[i * 4 + 3]!;
    const key = a ? ((data[i * 4]! << 24) | (data[i * 4 + 1]! << 16) | (data[i * 4 + 2]! << 8) | a) >>> 0 : 0;
    let n = index.get(key);
    if (n === undefined) {
      if (index.size >= 256) return PNG.sync.write(png);
      index.set(key, (n = index.size));
    }
    px[i] = n;
  }
  const colors = [...index.keys()];
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 3, 0, 0, 0], 8);
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) raw.set(px.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('PLTE', Buffer.from(colors.flatMap((c) => [(c >>> 24) & 255, (c >>> 16) & 255, (c >>> 8) & 255]))),
    chunk('tRNS', Buffer.from(colors.map((c) => c & 255))),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Записать заглушки для котов без настоящего листа; вернуть id котов-заглушек. */
export function writePlaceholders(m: Manifest, root = ROOT): string[] {
  const palette = JSON.parse(fs.readFileSync(path.join(root, 'palette.json'), 'utf8')) as Palette;
  const made: string[] = [];
  for (const [id, cat] of Object.entries(m.cats)) {
    if (fs.existsSync(path.join(root, 'dist', cat.sheet))) continue;
    const file = path.join(root, 'dist', 'placeholders', id, 'sheet.png');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, encodeIndexed(placeholderSheet(m, palette, id)));
    made.push(id);
  }
  return made;
}
