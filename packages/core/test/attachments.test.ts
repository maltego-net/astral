// Вложения (шаг 4.6): тип по содержимому, имя файла, удаление метаданных без пересжатия, фильтр секретов.
import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { detectKind, preflight, redactSecrets, sanitizeFilename, sniffType, stripImageMeta, uniqueName, zipNames } from '../src/index.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const bytes = (...parts: (number[] | string | Uint8Array)[]) => {
  const arr = parts.map((p) => (typeof p === 'string' ? enc(p) : p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const r = new Uint8Array(arr.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arr) r.set(a, (o += a.length) - a.length);
  return r;
};
const u32le = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
const u16le = (n: number) => [n & 0xff, (n >> 8) & 0xff];

/** ZIP с пустыми записями — для проверки office-контейнеров (распаковывать не нужно, только центральный каталог). */
function zip(names: string[]): Uint8Array {
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const n of names) {
    const name = enc(n);
    const lh = bytes([0x50, 0x4b, 0x03, 0x04], new Array(22).fill(0), u16le(name.length), u16le(0), name);
    const ch = bytes([0x50, 0x4b, 0x01, 0x02], new Array(24).fill(0), u16le(name.length), u16le(0), u16le(0), new Array(8).fill(0), u32le(offset), name);
    local.push(lh);
    central.push(ch);
    offset += lh.length;
  }
  const cd = bytes(...central);
  return bytes(...local, cd, [0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0], u16le(names.length), u16le(names.length), u32le(cd.length), u32le(offset), u16le(0));
}
const pngFile = (opts: { text?: boolean } = {}) => {
  const p = new PNG({ width: 2, height: 2 });
  p.data.set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 255]);
  const raw = new Uint8Array(PNG.sync.write(p));
  if (!opts.text) return raw;
  // вставить tEXt (GPS-строка) и eXIf перед IEND — как делают телефоны
  const chunk = (type: string, data: Uint8Array) => bytes([0, 0, 0, data.length], type, data, [0, 0, 0, 0]);
  const iend = raw.length - 12;
  return bytes(raw.subarray(0, iend), chunk('tEXt', enc('GPS\0 52.52N 13.40E')), chunk('eXIf', enc('MM\0*secret')), raw.subarray(iend));
};

describe('тип по содержимому', () => {
  it.each([
    ['a.pdf', bytes('%PDF-1.7\n'), 'pdf'],
    ['a.png', pngFile(), 'png'],
    ['a.jpg', bytes([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xd9]), 'jpeg'],
    ['a.webp', bytes('RIFF', u32le(4), 'WEBP'), 'webp'],
    ['a.gif', bytes('GIF89a....'), 'gif'],
    ['notes.md', bytes('# Привет\nсписок'), 'text'],
    ['a.docx', zip(['[Content_Types].xml', 'word/document.xml']), 'docx'],
    ['a.xlsx', zip(['[Content_Types].xml', 'xl/workbook.xml']), 'xlsx'],
  ])('%s разрешён', (name, b, kind) => {
    expect(sniffType(b, name)).toMatchObject({ ok: true, kind });
  });

  it.each([
    ['SVG под видом PNG', 'cat.png', bytes('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['HTML под видом PNG', 'cat.png', bytes('<!doctype html><script>alert(1)</script>')],
    ['docx без [Content_Types].xml', 'a.docx', zip(['word/document.xml'])],
    ['ZIP-архив под видом docx', 'a.docx', zip(['[Content_Types].xml', 'x.exe'])],
    ['PDF под видом картинки', 'a.jpg', bytes('%PDF-1.4')],
    ['бинарь под видом текста', 'a.txt', bytes([0x4d, 0x5a, 0x90, 0])],
    ['SVG', 'icon.svg', bytes('<svg/>')],
    ['HTML', 'page.html', bytes('<html>')],
    ['HEIC', 'photo.heic', bytes([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])],
  ])('%s → 415', (_, name, b) => {
    expect(sniffType(b, name)).toMatchObject({ ok: false, code: 415 });
  });

  it('текст больше 5 МБ → 413; предпроверка по имени и размеру', () => {
    expect(sniffType(new Uint8Array(6 * 1024 * 1024).fill(97), 'big.txt')).toMatchObject({ ok: false, code: 413 });
    expect(preflight('a.svg', 10)).toMatch(/SVG isn't allowed/);
    expect(preflight('a.pdf', 30 * 1024 * 1024)).toMatch(/over 25 MB/);
    expect(preflight('a.pdf', 1)).toBeNull();
    expect(zipNames(bytes('PK\x03\x04garbage'))).toBeNull();
    expect(detectKind(bytes('plain text'))).toBe('text');
  });
});

describe('имя файла', () => {
  it.each([
    ['../../x.pdf', 'pdf', 'x.pdf'],
    ['C:\\Users\\me\\..\\evil.pdf', 'pdf', 'evil.pdf'],
    ['CON.txt', 'txt', '_CON.txt'],
    ['nul', 'txt', '_nul.txt'],
    ['invoice\u202Efdp.exe', 'pdf', 'invoicefdp.pdf'],
    ['.env', 'txt', 'file.txt'],
    ['name. ', 'pdf', 'name.pdf'],
    ['Договор аренды (финал).pdf', 'pdf', 'Договор аренды (финал).pdf'],
    ['a<b>|c?.png', 'png', 'a_b__c_.png'],
  ])('%s → %s', (name, ext, want) => {
    expect(sanitizeFilename(name, ext)).toBe(want);
  });

  it('≤ 100 символов, расширение от типа, коллизия в задаче → (2)', () => {
    const long = sanitizeFilename(`${'x'.repeat(300)}.txt`, 'pdf');
    expect(long).toHaveLength(100);
    expect(long.endsWith('.pdf')).toBe(true);
    expect(uniqueName('a.pdf', new Set(['a.pdf', 'a (2).pdf']))).toBe('a (3).pdf');
    expect(uniqueName('b.pdf', new Set(['a.pdf']))).toBe('b.pdf');
  });
});

describe('метаданные картинок', () => {
  it('PNG: tEXt и eXIf удалены, пиксели те же', () => {
    const dirty = pngFile({ text: true });
    const clean = stripImageMeta(dirty, 'png');
    expect(new TextDecoder().decode(clean)).not.toMatch(/GPS|secret/);
    expect(Buffer.from(PNG.sync.read(Buffer.from(clean)).data)).toEqual(Buffer.from(PNG.sync.read(Buffer.from(pngFile())).data));
  });

  it('JPEG: APP1 (EXIF с GPS) и APP13 удалены, ориентация сохранена, данные скана байт в байт', () => {
    // EXIF big-endian: IFD0 с Orientation=6 и тегом GPS
    const tiff = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 2, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0x88, 0x25, 0, 4, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0];
    const exif = bytes('Exif\0\0', tiff, 'GPS 52.52N');
    const app1 = bytes([0xff, 0xe1, (exif.length + 2) >> 8, (exif.length + 2) & 0xff], exif);
    const app13 = bytes([0xff, 0xed, 0, 8], 'IPTC!!');
    const app0 = bytes([0xff, 0xe0, 0, 6], 'JFIF');
    const scan = bytes([0xff, 0xda, 0, 4, 1, 2, 3, 4, 5, 6, 0xff, 0xd9]);
    const clean = stripImageMeta(bytes([0xff, 0xd8], app1, app0, app13, scan), 'jpeg');
    const text = new TextDecoder('latin1').decode(clean);
    expect(text).not.toMatch(/GPS|IPTC/);
    expect(text).toMatch(/JFIF/);
    expect(Buffer.from(clean.subarray(clean.length - scan.length))).toEqual(Buffer.from(scan));
    // минимальный APP1 только с Orientation = 6
    const i = Buffer.from(clean).indexOf(Buffer.from('Exif\0\0'));
    expect(i).toBeGreaterThan(0);
    expect(clean[i + 6 + 8 + 2 + 8 + 1]).toBe(6);
  });

  it('WebP: EXIF и XMP удалены, флаги VP8X сброшены, размер RIFF пересчитан', () => {
    const chunk = (id: string, data: number[]) => bytes(id, u32le(data.length), data, data.length & 1 ? [0] : []);
    const body = bytes('WEBP', chunk('VP8X', [0x0c, 0, 0, 0, 1, 0, 0, 1, 0, 0]), chunk('VP8 ', [1, 2, 3, 4]), chunk('EXIF', [...enc('GPS!')]), chunk('XMP ', [...enc('<x/>')]));
    const clean = stripImageMeta(bytes('RIFF', u32le(body.length), body), 'webp');
    expect(new TextDecoder().decode(clean)).not.toMatch(/GPS|<x\/>/);
    expect(clean[20]! & 0x0c).toBe(0);
    expect(Buffer.from(clean).readUInt32LE(4)).toBe(clean.length - 8);
  });
});

describe('секреты', () => {
  it('redactSecrets заменяет токены, текст вокруг остаётся', () => {
    expect(redactSecrets('push with ghp_abcdefghijklmnopqrstuvwxyz0123456789 now')).toBe('push with [redacted] now');
    expect(redactSecrets('curl -H password=hunter22secret x')).toBe('curl -H [redacted] x');
    expect(redactSecrets('editing src/app.ts')).toBe('editing src/app.ts');
  });
});
