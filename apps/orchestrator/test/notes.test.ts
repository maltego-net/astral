// Заметки (5.4) на песочнице: индекс ссылок, backlinks/outgoing, переименование с минимальной правкой ссылок и
// конфликтом на одном файле, шаблоны, новая заметка по правилам vault, daily note.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { loadZones } from '../src/personas.ts';
import { notesConfig, notesService } from '../src/vault/notes.ts';
import { vaultStore } from '../src/vault/store.ts';

const REPO = path.resolve(new URL('../../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const zones = loadZones(REPO);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-notes-'));
const SANDBOX = path.join(tmp, 'vs');
beforeAll(() => {
  const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'create-vault-sandbox.mjs'), SANDBOX], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

// 2026-10-06 08:30 UTC = 10:30 в Берлине
const NOW = Date.UTC(2026, 9, 6, 8, 30);
function setup(extra: Record<string, string> = {}) {
  const dir = path.join(tmp, `v${Math.random().toString(36).slice(2)}`);
  fs.cpSync(SANDBOX, dir, { recursive: true });
  for (const [p, t] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), t);
  }
  const db = openDb(':memory:');
  let failNext = false;
  const store = vaultStore({
    root: dir, db, zones, tz: () => 'Europe/Berlin', broadcast: () => {}, now: () => NOW,
    beforeRename: () => {
      if (failNext) throw ((failNext = false), new Error('disk said no'));
    },
  });
  store.reindex();
  const notes = notesService({ store, db, config: notesConfig(dir), tz: () => 'Europe/Berlin', now: () => NOW });
  return { dir, db, store, notes, read: (p: string) => fs.readFileSync(path.join(dir, p), 'utf8'), failOnce: () => void (failNext = true) };
}

describe('config', () => {
  it('из .obsidian песочницы', () => {
    const c = notesConfig(SANDBOX);
    expect(c).toMatchObject({ newFolder: 'Inbox', attachments: '_System/Attachments', templates: '_System/Templates', daily: { folder: 'Journal', format: 'YYYY-MM-DD', template: '_System/Templates/Daily Note' } });
    expect(c.vaultName).toBe('vs');
    expect(notesConfig(path.join(tmp, 'none'), 'Core').vaultName).toBe('Core');
  });
});

describe('ссылки', () => {
  it('backlinks со строкой контекста, outgoing с неразрешёнными', () => {
    const { notes } = setup({
      'Career/A.md': '# A\n\nLinks to [[B]] and [[Missing]].\n',
      'Career/B.md': '# B\n',
      'Money/C.md': 'See [[b|bee]] here\n',
    });
    const l = notes.links('Career/B.md');
    expect(l.backlinks.map((b) => [b.from, b.context])).toEqual([
      ['Career/A.md', 'Links to [[B]] and [[Missing]].'],
      ['Money/C.md', 'See [[b|bee]] here'],
    ]);
    expect(notes.links('Career/A.md').outgoing.map((o) => [o.toName, o.path])).toEqual([
      ['B', 'Career/B.md'],
      ['Missing', null],
    ]);
  });
  it('дубли имён: backlink только у той заметки, куда ссылка разрешается', () => {
    const { notes } = setup({ 'Career/X.md': '', 'Money/X.md': '', 'Money/Y.md': '[[X]]\n' });
    expect(notes.links('Money/X.md').backlinks.map((b) => b.from)).toEqual(['Money/Y.md']);
    expect(notes.links('Career/X.md').backlinks).toEqual([]);
  });
  it('индекс обновляется после записи', () => {
    const { notes, store } = setup({ 'Career/B.md': '' });
    store.create('Inbox/New.md', 'now [[B]]', 'me');
    expect(notes.links('Career/B.md').backlinks.map((b) => b.from)).toEqual(['Inbox/New.md']);
  });
});

describe('переименование', () => {
  const extra = {
    'Career/Old.md': '---\naliases: [Oldie]\n---\n# Old\n\nSelf: [[Old#Plan]]\n',
    'Inbox/One.md': 'a [[Old]] b\nc [[Old|alias]] d\ne [[Career/Old#Plan]] f\ng [[Oldie]] h\n',
    'Money/Two.md': 'x ![[Old]]\nunrelated line\n',
  };
  it('предпросмотр и применение: меняется только имя в ссылке, alias-ссылки не трогаются', () => {
    const { notes, read, store, dir } = setup(extra);
    const before = read('Inbox/One.md');
    const hash = store.read('Career/Old.md').hash;
    expect(notes.renamePreview('Career/Old.md', 'Career/New name.md')).toMatchObject({ links: 5, notes: 3 });
    expect(read('Inbox/One.md')).toBe(before); // предпросмотр ничего не пишет
    const r = notes.rename('Career/Old.md', 'Career/New name.md', hash);
    expect(r.failed).toEqual([]);
    expect(r.updated.map((u) => [u.path, u.links]).sort()).toEqual([['Career/New name.md', 1], ['Inbox/One.md', 3], ['Money/Two.md', 1]]);
    expect(read('Inbox/One.md')).toBe('a [[New name]] b\nc [[New name|alias]] d\ne [[New name#Plan]] f\ng [[Oldie]] h\n');
    expect(read('Money/Two.md')).toBe('x ![[New name]]\nunrelated line\n');
    expect(read('Career/New name.md')).toContain('Self: [[New name#Plan]]');
    expect(fs.existsSync(path.join(dir, 'Career/Old.md'))).toBe(false);
  });
  it('конфликт на одном файле не ломает остальные; повтор дообновляет', () => {
    const { notes, read, store, failOnce } = setup(extra);
    const hash = store.read('Career/Old.md').hash;
    failOnce(); // первая запись ссылок упадёт
    const r = notes.rename('Career/Old.md', 'Inbox/Renamed.md', hash);
    expect(r.path).toBe('Inbox/Renamed.md');
    expect(r.failed).toHaveLength(1);
    expect(r.updated).toHaveLength(2);
    const retry = notes.relinkRetry('Career/Old.md', 'Inbox/Renamed.md', r.failed.map((f) => f.path));
    expect(retry.failed).toEqual([]);
    expect(read('Inbox/One.md')).toContain('a [[Renamed]] b');
    expect(read('Money/Two.md')).toContain('![[Renamed]]');
  });
  it('неуникальное новое имя — ссылка с путём', () => {
    const { notes, read, store } = setup({ ...extra, 'Money/Dup.md': '' });
    notes.rename('Career/Old.md', 'Career/Dup.md', store.read('Career/Old.md').hash);
    expect(read('Inbox/One.md')).toContain('a [[Career/Dup]] b');
  });
  it('ifHash устарел — 409, ничего не тронуто', () => {
    const { notes, read } = setup(extra);
    expect(() => notes.rename('Career/Old.md', 'Career/X.md', 'a'.repeat(64))).toThrow(/changed/);
    expect(read('Inbox/One.md')).toContain('[[Old]]');
  });
});

describe('шаблоны, новая заметка, daily', () => {
  it('значения type и area для подсказок свойств', () => {
    const { notes } = setup();
    expect(notes.values().type).toEqual(expect.arrayContaining(['daily', 'note']));
    expect(notes.values().area).toEqual(expect.arrayContaining(['inbox', 'journal']));
  });
  it('список шаблонов', () => {
    const { notes } = setup();
    expect(notes.templates().map((t) => t.name)).toEqual(['Daily Note', 'Finance Monthly', 'Weekly Review']);
  });
  it('новая заметка: Inbox, type atomic, area по папке, created сегодня', () => {
    const { notes, read } = setup();
    const r = notes.newNote('Quick idea');
    expect(r.path).toBe('Inbox/Quick idea.md');
    expect(read(r.path)).toBe('---\ntype: atomic\narea: inbox\ncreated: 2026-10-06\n---\n');
    expect(notes.newNote('Plan', 'Career').path).toBe('Career/Plan.md');
    expect(read('Career/Plan.md')).toMatch(/area: career/);
  });
  it('коллизия имени без учёта регистра — «Note exists» со ссылкой', () => {
    const { notes } = setup();
    try {
      notes.newNote('welcome');
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ statusCode: 409, message: 'Note exists — open it?', existing: 'Inbox/Welcome.md' });
    }
  });
  it('из шаблона: переменные подставлены, frontmatter шаблона слит, created сегодня', () => {
    const { notes, read } = setup();
    const r = notes.newNote('Week 41', 'Journal/Weekly Reviews', '_System/Templates/Weekly Review.md');
    expect(read(r.path)).toBe('---\ntype: weekly\narea: journal\ncreated: 2026-10-06\n---\n\n# Week 41\n\n## Wins\n\n## Next\n');
  });
  it('daily note: создаёт из шаблона, повтор — открывает', () => {
    const { notes, read } = setup();
    const a = notes.dailyNote('2026-10-06');
    expect(a).toMatchObject({ path: 'Journal/2026-10-06.md', created: true });
    expect(read(a.path)).toContain('# 2026-10-06\n\n## Plan');
    expect(read(a.path)).toContain('created: 2026-10-06');
    expect(notes.dailyNote('2026-10-06')).toMatchObject({ path: a.path, created: false, hash: a.hash });
    expect(notes.dailyNote('2026-10-01')).toMatchObject({ created: false }); // уже есть в песочнице
  });
});
