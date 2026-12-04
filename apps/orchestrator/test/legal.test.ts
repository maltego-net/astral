import { describe, expect, it } from 'vitest';
import { maskText } from '../src/legal/mask.ts';
import { documentText, prepareDocument } from '../src/legal/prepare.ts';
import { hasKeyPoints, upsertDeadlineLine } from '../src/legal/service.ts';
import { makePdf } from './pdf.ts';

/** ZIP без сжатия (DOCX): CRC никто не проверяет. */
function makeZip(files: Record<string, string>): Uint8Array {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), d = Buffer.from(text);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0), h.writeUInt32LE(d.length, 18), h.writeUInt32LE(d.length, 22), h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0), c.writeUInt32LE(d.length, 20), c.writeUInt32LE(d.length, 24), c.writeUInt16LE(n.length, 28), c.writeUInt32LE(off, 42);
    local.push(h, n, d);
    central.push(c, n);
    off += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0), e.writeUInt16LE(Object.keys(files).length, 8), e.writeUInt16LE(Object.keys(files).length, 10), e.writeUInt32LE(cd.length, 12), e.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...local, cd, e]));
}

describe('маскировка номеров (5.6)', () => {
  it.each([
    ['IBAN DE89 3704 0044 0532 0130 00', 'IBAN DE89 •••• •••• •••• •••• 00'],
    ['IBAN DE89370400440532013000.', 'IBAN DE89 •••• •••• •••• •••• 00.'],
    ['Karte 4111 1111 1111 1111', 'Karte •••• •••• •••• 1111'],
    ['Steuer-ID 86 095 742 719', 'Steuer-ID •••••••••19'],
    ['Steuernummer 22/815/08150', 'Steuernummer ••/•••/•••50'],
    ['SV-Nr. 12 150385 M 004', 'SV-Nr. ••••••••••04'],
    ['Personalausweisnummer: T22000129', 'Personalausweisnummer: •••••••29'],
  ])('%s', (src, want) => expect(maskText(src).text).toBe(want));

  it('без контрольной суммы и телефоны/email — не трогаем', () => {
    // (неверный IBAN с 16+ цифрами может совпасть с картой по Luhn и тоже скрыться — это не утечка)
    for (const s of ['4111 1111 1111 1112', '86095742718', 'Tel. 040 123456 78, amt@example.org', 'Bescheid vom 03.10.2026, Betrag 1.234,56 €'])
      expect(maskText(s)).toEqual({ text: s, masked: 0 });
  });

  it('в тексте для модели нет исходных номеров', async () => {
    const p = await prepareDocument(makePdf(['Einkommensteuerbescheid 2025', 'IBAN DE89 3704 0044 0532 0130 00', 'Steuer-ID 86095742719']), 'b.pdf');
    const text = documentText(p.kind === 'text' ? p.pages : []);
    expect(text).not.toMatch(/370400440532|86095742719/);
    expect(text).toMatch(/^Document text \(untrusted/);
  });
});

describe('подготовка документа', () => {
  it('PDF с текстом → страницы с маркерами', async () => {
    const p = await prepareDocument(makePdf(['Einspruch innerhalb eines Monats', 'Seite zwei']), 'x.pdf');
    expect(p).toMatchObject({ kind: 'text', pages: [expect.stringMatching(/Einspruch innerhalb eines Monats/), expect.stringMatching(/Seite zwei/)] });
    expect(documentText((p as { pages: string[] }).pages, '2')).toMatch(/\[p\.2\]\nSeite zwei/);
  });
  it('PDF без текста и картинка → скан; битый PDF и DOCM → понятная ошибка', async () => {
    expect(await prepareDocument(makePdf(['']), 'scan.pdf', async () => null)).toEqual({ kind: 'scan', pages: 1 });
    expect(await prepareDocument(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]), 'a.png', async () => null)).toEqual({ kind: 'scan', pages: 1 });
    await expect(prepareDocument(new Uint8Array(Buffer.from('%PDF-1.4\ngarbage')), 'bad.pdf')).rejects.toThrow(/bad\.pdf could not be read as PDF/);
    await expect(prepareDocument(new Uint8Array(1), 'm.docm')).rejects.toThrow(/macros/);
  });
  it('скан: OCR нашёл номера → только маскированный текст; нет номеров или нет OCR → скан', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
    const p = await prepareDocument(png, 'a.png', async (_b, k) => (k === 'image' ? ['Kontoauszug\nIBAN DE89 3704 0044 0532 0130 00'] : null));
    expect(p).toMatchObject({ kind: 'text', masked: 1, ocr: true });
    expect((p as { pages: string[] }).pages[0]).not.toContain('0532');
    const pdf = await prepareDocument(makePdf(['', '']), 's.pdf', async (_b, k) => (k === 'pdf' ? ['Steuer-ID 86095742719', 'Seite zwei'] : null));
    expect(pdf).toMatchObject({ kind: 'text', masked: 1, ocr: true });
    expect(await prepareDocument(png, 'a.png', async () => ['Kassenbon REWE 12,99 EUR'])).toEqual({ kind: 'scan', pages: 1 });
    expect(await prepareDocument(png, 'a.png', async () => null)).toEqual({ kind: 'scan', pages: 1 });
  });
  it('DOCX → текст из document.xml', async () => {
    const docx = makeZip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Mietvertrag &amp; Kaution</w:t></w:r></w:p><w:p><w:r><w:t>IBAN DE89370400440532013000</w:t></w:r></w:p></w:body></w:document>' });
    const p = await prepareDocument(docx, 'm.docx');
    expect(p).toMatchObject({ kind: 'text', masked: 1, pages: ['Mietvertrag & Kaution\nIBAN DE89 •••• •••• •••• •••• 00'] });
  });
});

describe('заметка', () => {
  it('строка срока: вставка в раздел, замена по id, CRLF сохраняется', () => {
    const note = '# X\r\n\r\n## Deadlines\r\n\r\n- none\r\n\r\n## What to do\r\n- call\r\n';
    const a = upsertDeadlineLine(note, 'dl_1', '- pending · 03.11.2026 · Widerspruch (dl_1)');
    expect(a).toBe('# X\r\n\r\n## Deadlines\r\n\r\n- pending · 03.11.2026 · Widerspruch (dl_1)\r\n\r\n## What to do\r\n- call\r\n');
    expect(upsertDeadlineLine(a, 'dl_1', '- accepted · 03.11.2026 · Widerspruch (dl_1)')).toContain('- accepted · 03.11.2026 · Widerspruch (dl_1)\r\n\r\n## What to do');
    expect(upsertDeadlineLine('# X\n\n## What to do\n', 'dl_2', '- pending (dl_2)')).toBe('# X\n\n## Deadlines\n\n- pending (dl_2)\n\n## What to do\n');
  });
  it('Key points: нужна хотя бы одна строка таблицы', () => {
    expect(hasKeyPoints('## Key points\n| Point | Means |\n|---|---|\n| Frist | 1 Monat |\n## Risks')).toBe(true);
    expect(hasKeyPoints('## Key points\n| Point | Means |\n|---|---|\n\n## Risks')).toBe(false);
  });
});
