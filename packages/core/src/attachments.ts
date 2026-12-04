// Вложения (шаг 4.6): белый список и лимиты, тип по содержимому (магические байты), безопасное имя файла,
// удаление EXIF / XMP / GPS из картинок без пересжатия. Без node-модулей: общий код оркестратора, раннера и веба.

export const MB = 1024 * 1024;
export const ATTACH = {
  /** Файлов за один бросок. */
  maxFiles: 5,
  perHour: 30,
  totalBytes: 2 * 1024 * MB,
  /** Больше этого не принимаем ни для какого типа: поток обрывается с 413. */
  streamCap: 25 * MB,
  draftDays: 7,
  /** Блоб живёт столько после закрытия последней задачи, которая на него ссылается. */
  blobDays: 30,
};

export type AttachKind = 'pdf' | 'png' | 'jpeg' | 'webp' | 'gif' | 'text' | 'docx' | 'xlsx' | 'pptx';
export const ATTACH_TYPES: Record<AttachKind, { ext: string[]; max: number; label: string }> = {
  pdf: { ext: ['pdf'], max: 25 * MB, label: 'PDF' },
  png: { ext: ['png'], max: 25 * MB, label: 'PNG' },
  jpeg: { ext: ['jpg', 'jpeg'], max: 25 * MB, label: 'JPEG' },
  webp: { ext: ['webp'], max: 25 * MB, label: 'WebP' },
  gif: { ext: ['gif'], max: 25 * MB, label: 'GIF' },
  text: { ext: ['txt', 'md', 'csv', 'json', 'log'], max: 5 * MB, label: 'text' },
  docx: { ext: ['docx'], max: 25 * MB, label: 'Word' },
  xlsx: { ext: ['xlsx'], max: 25 * MB, label: 'Excel' },
  pptx: { ext: ['pptx'], max: 25 * MB, label: 'PowerPoint' },
};
const MIME: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
/** Что можно выбрать в <input type=file accept>. image/* — iOS сам отдаёт HEIC как JPEG. */
export const ACCEPT = 'image/*,application/pdf,text/*,.md,.csv,.json,.log,.docx,.xlsx,.pptx';
export const IMAGE_KINDS: readonly AttachKind[] = ['png', 'jpeg', 'webp', 'gif'];

export const extOf = (name: string) => /\.([^./\\]+)$/.exec(name)?.[1]?.toLowerCase() ?? '';
const kindOfExt = (ext: string) => (Object.keys(ATTACH_TYPES) as AttachKind[]).find((k) => ATTACH_TYPES[k].ext.includes(ext)) ?? null;
const human = (n: number) => `${Math.round(n / MB)} MB`;

/** Быстрый отказ на клиенте по имени и размеру; источник правды — сервер. null — можно грузить. */
export function preflight(name: string, size: number): string | null {
  const ext = extOf(name);
  const kind = kindOfExt(ext);
  if (!kind) return `${ext ? ext.toUpperCase() : 'This file type'} isn't allowed`;
  if (size > ATTACH_TYPES[kind].max) return `${name} is over ${human(ATTACH_TYPES[kind].max)}`;
  return null;
}

const starts = (b: Uint8Array, sig: number[], at = 0) => sig.every((x, i) => b[at + i] === x);
const ascii = (b: Uint8Array, s: string, at = 0) => starts(b, [...s].map((c) => c.charCodeAt(0)), at);
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u32le = (b: Uint8Array, i: number) => (b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24)) >>> 0;
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;

/** Имена записей ZIP из центрального каталога — без распаковки. null — не ZIP или битый. */
export function zipNames(b: Uint8Array): string[] | null {
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--)
    if (u32le(b, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) return null;
  const count = u16le(b, eocd + 10);
  let p = u32le(b, eocd + 16);
  const names: string[] = [];
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (p + 46 > b.length || u32le(b, p) !== 0x02014b50) return null;
    const len = u16le(b, p + 28);
    names.push(dec.decode(b.subarray(p + 46, p + 46 + len)));
    p += 46 + len + u16le(b, p + 30) + u16le(b, p + 32);
  }
  return names;
}
const OFFICE: [AttachKind, string][] = [
  ['docx', 'word/document.xml'],
  ['xlsx', 'xl/workbook.xml'],
  ['pptx', 'ppt/presentation.xml'],
];

/** Что это за файл на самом деле — по первым байтам (у текста и ZIP — по всему содержимому). */
export function detectKind(b: Uint8Array): AttachKind | null {
  if (ascii(b, '%PDF-')) return 'pdf';
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (starts(b, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (ascii(b, 'RIFF') && ascii(b, 'WEBP', 8)) return 'webp';
  if (ascii(b, 'GIF87a') || ascii(b, 'GIF89a')) return 'gif';
  if (starts(b, [0x50, 0x4b, 0x03, 0x04])) {
    const names = zipNames(b);
    if (!names?.includes('[Content_Types].xml')) return null;
    return OFFICE.find(([, part]) => names.includes(part))?.[0] ?? null;
  }
  if (b.includes(0)) return null;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b);
    return 'text';
  } catch {
    return null;
  }
}

export type Sniffed = { ok: true; kind: AttachKind; ext: string; mime: string } | { ok: false; code: 413 | 415; error: string };

/** Тип по содержимому + сверка с расширением и лимитом. Несовпадение расширения и содержимого → 415. */
export function sniffType(b: Uint8Array, name: string): Sniffed {
  const ext = extOf(name);
  const claimed = kindOfExt(ext);
  if (!claimed) return { ok: false, code: 415, error: `${ext ? ext.toUpperCase() : 'This file type'} isn't allowed` };
  const kind = detectKind(b);
  if (!kind) return { ok: false, code: 415, error: `${name}: the content isn't an allowed type` };
  if (kind !== claimed) return { ok: false, code: 415, error: `${name} says ${ATTACH_TYPES[claimed].label}, but the content is ${ATTACH_TYPES[kind].label}` };
  if (b.length > ATTACH_TYPES[kind].max) return { ok: false, code: 413, error: `${name} is over ${human(ATTACH_TYPES[kind].max)}` };
  return { ok: true, kind, ext, mime: MIME[ext]! };
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
/**
 * Безопасное имя: NFC, без управляющих символов и bidi-overrides (трюк `invoice‮fdp.exe`), без путей,
 * ведущих и хвостовых точек и пробелов, без зарезервированных имён Windows, ≤ 100 символов, расширение — от типа.
 * Остаются буквы, цифры и ` _ . - ( )` — то же проверяет kityz-recv в WSL.
 */
export function sanitizeFilename(name: string, ext: string): string {
  let s = name.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '');
  s = s.split(/[\\/]/).pop() ?? '';
  s = s.replace(/\.[^.]*$/, ''); // расширение ставим своё
  s = s.replace(/[^\p{L}\p{N}\p{M}_.\- ()]/gu, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (RESERVED.test(s.split('.')[0] ?? '')) s = `_${s}`;
  s = s.slice(0, 100 - ext.length - 1).replace(/[.\s]+$/, '');
  return `${s || 'file'}.${ext}`;
}
/** Имя занято в задаче → `name (2).pdf`. */
export function uniqueName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 2; ; n++) {
    const c = `${base.slice(0, 100 - ext.length - 5)} (${n})${ext}`;
    if (!taken.has(c)) return c;
  }
}
/** Заголовок git-блоба: sha1(`blob <size>\0` + содержимое) — так guard узнаёт точную копию вложения в коммите. */
export const gitBlobHeader = (size: number) => `blob ${size}\0`;

// ---------------- метаданные картинок ----------------

/** Ориентация из EXIF (APP1) JPEG — её сохраняем, иначе фото с iPhone ляжет боком. */
function exifOrientation(seg: Uint8Array): number | null {
  if (!ascii(seg, 'Exif\0\0')) return null;
  const t = seg.subarray(6);
  const le = ascii(t, 'II');
  const r16 = (i: number) => (le ? u16le(t, i) : (t[i]! << 8) | t[i + 1]!);
  const r32 = (i: number) => (le ? u32le(t, i) : u32be(t, i));
  const ifd = r32(4);
  if (ifd + 2 > t.length) return null;
  for (let n = r16(ifd), i = ifd + 2; n > 0 && i + 12 <= t.length; n--, i += 12) if (r16(i) === 0x0112) return r16(i + 8);
  return null;
}
/** Минимальный APP1: только тег Orientation. */
function orientationApp1(o: number): Uint8Array {
  const body = [...'Exif\0\0'].map((c) => c.charCodeAt(0)).concat([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0]); // тег 0x0112, SHORT, 1 значение; следующего IFD нет
  const len = body.length + 2;
  return Uint8Array.from([0xff, 0xe1, len >> 8, len & 0xff, ...body]);
}

function stripJpeg(b: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [b.subarray(0, 2)];
  let orientation: number | null = null;
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const m = b[i + 1]!;
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m === 0xda || m === 0xd9) break; // дальше — данные скана: копируем как есть, без пересжатия
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) {
      out.push(b.subarray(i, i + 2));
      i += 2;
      continue;
    }
    const end = i + 2 + ((b[i + 2]! << 8) | b[i + 3]!);
    if (m === 0xe1) orientation ??= exifOrientation(b.subarray(i + 4, end));
    else if (m !== 0xed) out.push(b.subarray(i, end)); // APP1 (EXIF, XMP) и APP13 (IPTC) — прочь
    i = end;
  }
  if (orientation && orientation !== 1) out.splice(1, 0, orientationApp1(orientation));
  out.push(b.subarray(i));
  return concat(out);
}

const PNG_DROP = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt']);
function stripPng(b: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [b.subarray(0, 8)];
  let i = 8;
  const dec = new TextDecoder();
  while (i + 12 <= b.length) {
    const end = i + 12 + u32be(b, i);
    if (!PNG_DROP.has(dec.decode(b.subarray(i + 4, i + 8)))) out.push(b.subarray(i, end));
    i = end;
  }
  return concat(out);
}

function stripWebp(b: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [b.slice(0, 12)];
  let i = 12;
  const dec = new TextDecoder();
  while (i + 8 <= b.length) {
    const id = dec.decode(b.subarray(i, i + 4));
    const size = u32le(b, i + 4);
    const end = i + 8 + size + (size & 1);
    if (id === 'VP8X') {
      const c = b.slice(i, end);
      c[8] = c[8]! & ~0x0c; // флаги «есть EXIF» и «есть XMP»
      out.push(c);
    } else if (id !== 'EXIF' && id !== 'XMP ') out.push(b.subarray(i, end));
    i = end;
  }
  const r = concat(out);
  const n = r.length - 8;
  r.set([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff], 4);
  return r;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const r = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) r.set(p, (o += p.length) - p.length);
  return r;
}

/** EXIF, XMP, GPS прочь, пиксели не трогаем. Битый файл — возвращается как есть (его уже проверил sniffType). */
export function stripImageMeta(b: Uint8Array, kind: AttachKind): Uint8Array {
  try {
    if (kind === 'jpeg') return stripJpeg(b);
    if (kind === 'png') return stripPng(b);
    if (kind === 'webp') return stripWebp(b);
  } catch {}
  return b;
}
