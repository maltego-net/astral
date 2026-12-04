// npm run sprites:check (шаг 4.2): контракт, листы, пиксели, звуки. Нет листа — заглушка (предупреждение); ошибка — код 1.
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { ManifestV2, type Manifest } from './contract.ts';
import { writePlaceholders } from './placeholder.ts';
import { hexRgb } from './runtime/atlas.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const MAX_SHEET_BYTES = 150 * 1024;

export interface CatReport {
  id: string;
  status: 'real' | 'placeholder' | 'error';
  errors: string[];
  warnings: string[];
}
export interface Report {
  cats: CatReport[];
  warnings: string[];
  errors: string[];
}

/** Проверка одного листа по контракту: размеры, прозрачные углы, ошейник, альфа 0/255, gaze. */
export function checkSheet(png: { width: number; height: number; data: Uint8Array | Buffer }, m: Manifest, catId: string): string[] {
  const errors: string[] = [];
  const px = (x: number, y: number) => png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4);
  const key = hexRgb(m.collar.keyColor);
  const clips: [string, Manifest['clips'][string]][] = [...Object.entries(m.clips), ['special', m.cats[catId]!.special]];
  let semi = 0;
  for (let i = 3; i < png.data.length; i += 4) if (png.data[i] !== 0 && png.data[i] !== 255) semi++;
  if (semi) errors.push(`${semi} semi-transparent pixels (alpha must be 0 or 255: no antialiasing)`);

  for (const [name, c] of clips) {
    const [fw, fh] = c.frameSize ?? m.frameSize;
    if (png.width < c.frames * fw) errors.push(`clip ${name}: sheet is ${png.width}px wide, needs ${c.frames} × ${fw} = ${c.frames * fw}`);
    if (png.height < (c.row + 1) * fh) {
      errors.push(`clip ${name}: row ${c.row} is outside the sheet (height ${png.height}, needs ${(c.row + 1) * fh})`);
      continue;
    }
    const frames = Math.min(c.frames, Math.floor(png.width / fw));
    let hasKey = false;
    for (let f = 0; f < frames; f++) {
      const x0 = f * fw;
      const y0 = c.row * fh;
      for (const [x, y] of [[x0, y0], [x0 + fw - 1, y0], [x0, y0 + fh - 1], [x0 + fw - 1, y0 + fh - 1]] as const)
        if (px(x, y)[3]) {
          errors.push(`clip ${name} frame ${f}: corner (${x - x0},${y - y0}) is not transparent`);
          break;
        }
      for (let y = y0; y < y0 + fh && !hasKey; y++)
        for (let x = x0; x < x0 + fw; x++) {
          const p = px(x, y);
          if (p[3] && p[0] === key[0] && p[1] === key[1] && p[2] === key[2]) {
            hasKey = true;
            break;
          }
        }
    }
    if (['sit', 'think', 'switch'].includes(name) && !hasKey) errors.push(`clip ${name}: no collar key color ${m.collar.keyColor} (the collar cannot be recolored)`);
    if (name === 'gaze' && c.eyes && c.frameNames) {
      const [ex, ey, ew, eh] = c.eyes;
      const eyesOf = (f: number) => {
        const out: number[] = [];
        for (let y = ey; y < ey + eh; y++) for (let x = ex; x < ex + ew; x++) out.push(...px(f * fw + x, c.row * fh + y));
        return out.join();
      };
      const center = eyesOf(c.frameNames.indexOf('center'));
      for (const dir of ['left', 'right', 'up', 'down']) {
        const i = c.frameNames.indexOf(dir);
        if (i >= 0 && eyesOf(i) === center) errors.push(`clip gaze: frame "${dir}" looks the same as "center" in the eyes area`);
      }
    }
  }
  return errors;
}

/** Звуки: все id из manifest экспортируются из sounds/sounds.ts. */
export function checkSounds(m: Manifest, root = ROOT): string[] {
  const file = path.join(root, 'sounds', 'sounds.ts');
  const ids = new Set([...m.sounds, ...Object.values(m.clips).flatMap((c) => (c.sounds ?? []).map((s) => s.id)), ...Object.values(m.cats).flatMap((c) => (c.special.sounds ?? []).map((s) => s.id))]);
  if (!fs.existsSync(file)) return [`sounds/sounds.ts is not there yet (${ids.size} sounds expected)`];
  const src = fs.readFileSync(file, 'utf8');
  return [...ids].filter((id) => !new RegExp(`\\b${id}\\b`).test(src)).map((id) => `sound "${id}" is not exported from sounds/sounds.ts`);
}

export function runCheck(root = ROOT): Report {
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const parsed = ManifestV2.safeParse(raw);
  if (!parsed.success) return { cats: [], warnings: [], errors: parsed.error.issues.map((i) => `manifest.json ${i.path.join('.')}: ${i.message}`) };
  const m = parsed.data;
  const placeholders = new Set(writePlaceholders(m, root));
  const cats = Object.entries(m.cats).map(([id, cat]): CatReport => {
    const real = path.join(root, 'dist', cat.sheet);
    const file = placeholders.has(id) || !fs.existsSync(real) ? path.join(root, 'dist', 'placeholders', id, 'sheet.png') : real;
    const warnings: string[] = [];
    if (placeholders.has(id)) warnings.push('no sheet yet: using a placeholder');
    const bytes = fs.statSync(file).size;
    if (bytes > MAX_SHEET_BYTES) warnings.push(`sheet is ${Math.round(bytes / 1024)} KB (> 150 KB: extra transparency or a 32-bit palette?)`);
    const errors = checkSheet(PNG.sync.read(fs.readFileSync(file)), m, id);
    return { id, status: errors.length ? 'error' : placeholders.has(id) ? 'placeholder' : 'real', errors, warnings };
  });
  const warnings = [...checkSounds(m, root), ...Object.entries(m.props).filter(([, p]) => !fs.existsSync(path.join(root, 'dist', p.sheet))).map(([id]) => `prop "${id}" has no PNG yet`)];
  return { cats, warnings, errors: [] };
}

if (import.meta.main) {
  const r = runCheck();
  fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'dist', 'check-report.json'), JSON.stringify({ at: new Date().toISOString(), ...r }, null, 2));
  const quiet = process.argv.includes('--quiet');
  for (const e of r.errors) console.error(`✗ ${e}`);
  for (const c of r.cats) {
    if (!quiet || c.status === 'error') console.log(`${c.status === 'real' ? '✓' : c.status === 'placeholder' ? '…' : '✗'} ${c.id.padEnd(8)} ${c.status}`);
    for (const e of c.errors) console.log(`    ✗ ${e}`);
    if (!quiet) for (const w of c.warnings) console.log(`    · ${w}`);
  }
  if (!quiet && r.warnings.length) console.log(`· ${r.warnings.length} warnings (sounds, props): see dist/check-report.json`);
  if (r.errors.length || r.cats.some((c) => c.status === 'error')) process.exit(1);
}
