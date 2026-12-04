// Notes (5.4): no-op на корпусе, блоки (минимальные правки), слияние (3 сценария + frontmatter по ключам + черновик),
// окончания строк, безопасность отображения (§6).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { blockAt, continueMarkup, deleteBlock, duplicateBlock, moveBlock, toggleTask, turnInto } from '../src/notes/blocks.ts';
import { linkName } from '../src/notes/editor.ts';
import { history, periodOf } from '../src/notes/history.ts';
import { mdParser } from '../src/notes/md.ts';
import { merge3, resolve, restoreEol } from '../src/notes/merge.ts';
import { imageKind, safeHref } from '../src/notes/preview.ts';
import { keepFormat } from '../../orchestrator/src/vault/store.ts';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const run = (doc: string, spec: TransactionSpec | null) => (spec ? EditorState.create({ doc }).update(spec).state.doc.toString() : doc);
const st = (doc: string) => EditorState.create({ doc });

describe('no-op round-trip на корпусе', () => {
  const dir = path.join(ROOT, 'test/fixtures/notes-corpus');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  it('корпус ≥ 40 файлов', () => expect(files.length).toBeGreaterThanOrEqual(40));
  it.each(files)('%s — байт-в-байт', (f) => {
    const buf = fs.readFileSync(path.join(dir, f));
    const raw = buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? buf.subarray(3).toString('utf8') : buf.toString('utf8');
    const doc = st(raw.replace(/\r\n?/g, '\n')).doc.toString();
    expect(keepFormat(buf, restoreEol(raw, doc)).equals(buf)).toBe(true);
  });
});

describe('блоки', () => {
  const doc = 'Intro para\nsecond line\n\n- item\n  - child\n  - child 2\n- next\n\n> quote\n> more\n\n```js\ncode\n```\n';
  it('blockAt: абзац, элемент списка с детьми, цитата, код', () => {
    const s = st(doc);
    expect(blockAt(s, 2)).toEqual({ first: 1, last: 2, kind: 'paragraph' });
    expect(blockAt(s, 4)).toEqual({ first: 4, last: 6, kind: 'list' });
    expect(blockAt(s, 5)).toEqual({ first: 5, last: 5, kind: 'list' });
    expect(blockAt(s, 10)).toEqual({ first: 9, last: 10, kind: 'quote' });
    expect(blockAt(s, 13)).toEqual({ first: 12, last: 14, kind: 'code' });
  });
  it('перенос элемента списка вместе с детьми', () => {
    const s = st(doc);
    expect(run(doc, moveBlock(s, blockAt(s, 4), 8))).toBe('Intro para\nsecond line\n\n- next\n- item\n  - child\n  - child 2\n\n> quote\n> more\n\n```js\ncode\n```\n');
    expect(run(doc, moveBlock(s, blockAt(s, 7), 1))).toBe('- next\nIntro para\nsecond line\n\n- item\n  - child\n  - child 2\n\n> quote\n> more\n\n```js\ncode\n```\n');
    expect(moveBlock(s, blockAt(s, 4), 5)).toBeNull();
  });
  it('turn into, duplicate, delete, галочка', () => {
    const s = st('one\ntwo\n\n- [ ] task\n');
    expect(run('one\ntwo\n\n- [ ] task\n', turnInto(s, { first: 1, last: 1, kind: 'paragraph' }, 'todo'))).toBe('- [ ] one\ntwo\n\n- [ ] task\n');
    expect(run('one\ntwo\n\n- [ ] task\n', turnInto(s, blockAt(s, 1), 'numbered'))).toBe('1. one\n2. two\n\n- [ ] task\n');
    expect(run('one\ntwo\n\n- [ ] task\n', turnInto(s, blockAt(s, 4), 'h2'))).toBe('one\ntwo\n\n## task\n');
    expect(run('one\ntwo\n\n- [ ] task\n', duplicateBlock(s, blockAt(s, 4)))).toBe('one\ntwo\n\n- [ ] task\n- [ ] task\n');
    expect(run('one\ntwo\n\n- [ ] task\n', deleteBlock(s, blockAt(s, 1)))).toBe('\n- [ ] task\n');
    expect(run('one\ntwo\n\n- [ ] task\n', toggleTask(s, 11))).toBe('one\ntwo\n\n- [x] task\n');
  });
  it('Enter продолжает список и выходит из пустого элемента', () => {
    const at = (doc: string) => EditorState.create({ doc, selection: { anchor: doc.length } });
    expect(run('- [x] done', continueMarkup(at('- [x] done')))).toBe('- [x] done\n- [ ] ');
    expect(run('9) nine', continueMarkup(at('9) nine')))).toBe('9) nine\n10) ');
    expect(run('a\n- ', continueMarkup(at('a\n- ')))).toBe('a\n');
    expect(run('> q', continueMarkup(at('> q')))).toBe('> q\n> ');
    expect(continueMarkup(at('plain'))).toBeNull();
  });
  it('ссылка по имени; путь — только если имя не уникально', () => {
    const names = [{ path: 'Career/Ideas.md' }, { path: 'Money/Ideas.md' }, { path: 'Inbox/Welcome.md' }];
    expect(linkName('Inbox/Welcome.md', names)).toBe('Welcome');
    expect(linkName('Money/Ideas.md', names)).toBe('Money/Ideas');
  });
});

describe('слияние', () => {
  const base = 'para one\n\npara two\n\npara three\n';
  it('у меня нет правок — их версия', () => {
    expect(merge3(base, base, 'para one\n\nTHEIRS\n\npara three\n')).toMatchObject({ clean: true, text: 'para one\n\nTHEIRS\n\npara three\n' });
  });
  it('правки не пересекаются — слито', () => {
    const m = merge3(base, 'MINE one\n\npara two\n\npara three\n', 'para one\n\npara two\n\nTHEIRS three\n');
    expect(m).toMatchObject({ clean: true, text: 'MINE one\n\npara two\n\nTHEIRS three\n' });
  });
  it('правки пересекаются — конфликт; Mine / Theirs / Both', () => {
    const m = merge3(base, 'para one\n\nMINE two\n\npara three\n', 'para one\n\nTHEIRS two\n\npara three\n');
    expect(m.clean).toBe(false);
    expect(resolve(m, ['mine'])).toBe('para one\n\nMINE two\n\npara three\n');
    expect(resolve(m, ['theirs'])).toBe('para one\n\nTHEIRS two\n\npara three\n');
    expect(resolve(m, ['both'])).toBe('para one\n\nMINE two\nTHEIRS two\n\npara three\n');
  });
  it('frontmatter — по ключам: соседние ключи с разных сторон не конфликтуют', () => {
    const b = '---\ntype: atomic\narea: career\nstatus: draft\n---\nBody\n';
    const mine = '---\ntype: project\narea: career\nstatus: draft\n---\nBody\n';
    const theirs = '---\ntype: atomic\narea: money\nstatus: draft\nnew: 1\n---\nBody\n';
    expect(merge3(b, mine, theirs)).toMatchObject({ clean: true, text: '---\ntype: project\narea: money\nstatus: draft\nnew: 1\n---\nBody\n', keyConflicts: [] });
    const both = merge3(b, mine, '---\ntype: moc\narea: career\nstatus: draft\n---\nBody\n');
    expect(both).toMatchObject({ clean: true, keyConflicts: ['type'] });
    expect(both.text).toContain('type: project');
  });
  it('удалённый извне ключ удаляется; тело сливается отдельно', () => {
    const b = '---\na: 1\nb: 2\n---\nx\n\ny\n';
    expect(merge3(b, '---\na: 1\nb: 2\n---\nX\n\ny\n', '---\na: 1\n---\nx\n\nY\n').text).toBe('---\na: 1\n---\nX\n\nY\n');
  });
  it('восстановление черновика поверх новой версии с диска', () => {
    const draft = { baseText: base, text: 'para one\n\npara two — edited offline\n\npara three\n' };
    const disk = 'para one\n\npara two\n\npara three\n\nadded in Obsidian\n';
    expect(merge3(draft.baseText, draft.text, disk)).toMatchObject({ clean: true, text: 'para one\n\npara two — edited offline\n\npara three\n\nadded in Obsidian\n' });
  });
});

describe('окончания строк', () => {
  it('без правок — как было (CRLF, CR, смешанные)', () => {
    for (const o of ['a\r\nb\nc\r\n', 'a\r\nb\r\nc', 'a\rb\r\n', 'x\ny\n']) expect(restoreEol(o, o.replace(/\r\n?/g, '\n'))).toBe(o);
  });
  it('изменённая строка — преобладающее окончание, остальные — свои', () => {
    expect(restoreEol('a\r\nb\nc\r\n', 'a\nB\nc\n')).toBe('a\r\nB\r\nc\r\n');
    expect(restoreEol('a\r\nb\r\n', 'a\nb\nnew\n')).toBe('a\r\nb\r\nnew\r\n');
  });
});

describe('безопасность отображения', () => {
  it('кликабельны только http, https, mailto, obsidian', () => {
    for (const ok of ['https://example.com', 'http://x', 'mailto:a@b.c', 'obsidian://open?vault=v', '<https://x.y>']) expect(safeHref(ok)).not.toBeNull();
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:x', 'data:text/html,hi', 'vbscript:msgbox', 'file:///etc/passwd', '//evil.example'])
      expect(safeHref(bad), bad).toBeNull();
  });
  it('картинки: внешняя — по кнопке, SVG — ссылка на скачивание, data: — никак', () => {
    expect(imageKind('https://tracker.example/pixel.gif')).toBe('external');
    expect(imageKind('_System/Attachments/pixel.png')).toBe('vault');
    expect(imageKind('logo.svg')).toBe('svg');
    expect(imageKind('data:image/png;base64,AAAA')).toBeNull();
    expect(imageKind('javascript:x.png')).toBeNull();
  });
  it('<script> и <img onerror> — узлы HTML (показываются текстом), не ссылки и не картинки', () => {
    const doc = '<script>alert(1)</script>\n\nText <img src=x onerror=alert(1)> end\n';
    const names: string[] = [];
    mdParser.parse(doc).iterate({ enter: (n) => void names.push(n.name) });
    expect(names).toContain('HTMLBlock');
    expect(names).toContain('HTMLTag');
    expect(names).not.toContain('Image');
  });
  it('в коде Notes нет innerHTML и dangerouslySetInnerHTML', () => {
    const dir = path.join(ROOT, 'apps/web/src/notes');
    for (const f of fs.readdirSync(dir).filter((x) => /\.tsx?$/.test(x))) expect(fs.readFileSync(path.join(dir, f), 'utf8'), f).not.toMatch(/innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|outerHTML/);
  });
});

describe('история заметок', () => {
  const now = new Date(2026, 10, 26, 12);
  const at = (days: number) => new Date(2026, 10, 26 - days, 9).toISOString();

  it('группы по дню изменения, дальше — по месяцам', () => {
    expect([0, 1, 5, 20, 60].map((d) => periodOf(at(d), now))).toEqual(['Today', 'Yesterday', 'This week', 'November 2026', 'September 2026']);
    expect(periodOf(null, now)).toBe('Earlier');
  });

  it('свежие сверху; логи агентов скрыты, пока не попросят; лимит считает все группы', () => {
    const notes = [{ path: 'Journal/old.md', mtime: at(40) }, { path: 'AI/Logs/Agent log.md', mtime: at(0) }, { path: 'Inbox/idea.md', mtime: at(0) }, { path: 'Inbox/photo.png', mtime: at(0) }];
    const own = history(notes, { query: '', system: false, limit: 10, now });
    expect(own.total).toBe(2);
    expect(own.groups.map(([p, n]) => [p, n.map((x) => x.path)])).toEqual([['Today', ['Inbox/idea.md']], ['October 2026', ['Journal/old.md']]]);
    expect(history(notes, { query: 'log', system: true, limit: 10, now }).total).toBe(1);
    expect(history(notes, { query: '', system: false, limit: 1, now }).groups).toHaveLength(1);
  });
});

