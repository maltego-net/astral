// Заметки (5.4): разбор и разрешение wikilinks (таблица как в Obsidian), переименование текста ссылки, шаблоны,
// минимальные правки свойств.
import { describe, expect, it } from 'vitest';
import { dateParts, formatDate, localParts, noteName, parseLinks, renameLinkText, renderTemplate, resolveLink, type LinkTarget } from '../src/index.ts';
import { deleteProp, mergeProps, readProps, setProp } from '../src/frontmatter.ts';

const FILES: LinkTarget[] = [
  { path: 'Inbox/Welcome.md' },
  { path: 'Career/Projects/Kityz.md', aliases: ['Cats app'] },
  { path: 'Career/Ideas.md' },
  { path: 'Money/Ideas.md' },
  { path: 'Money/Budget Rules & Caps.md', aliases: ['Budget'] },
  { path: 'Journal/2026-10-01.md' },
  { path: 'Archive/Old/Welcome.md' },
  { path: '_System/Attachments/pixel.png' },
  { path: 'Home.md' },
  { path: 'Learning/Kityz notes.md', aliases: ['ideas'] },
];

describe('parseLinks', () => {
  it('все формы ссылок', () => {
    const t = 'See [[Kityz]], [[Kityz|the app]], [[Kityz#Plan B]], [[Kityz^abc]], [[Kityz#^abc]]\n![[pixel.png]] and ![[Home]]';
    const l = parseLinks(t);
    expect(l.map((x) => [x.name, x.heading, x.block, x.alias, x.embed, x.line])).toEqual([
      ['Kityz', null, null, null, false, 1],
      ['Kityz', null, null, 'the app', false, 1],
      ['Kityz', 'Plan B', null, null, false, 1],
      ['Kityz', null, 'abc', null, false, 1],
      ['Kityz', null, 'abc', null, false, 1],
      ['pixel.png', null, null, null, true, 2],
      ['Home', null, null, null, true, 2],
    ]);
    expect(t.slice(l[5]!.start, l[5]!.end)).toBe('![[pixel.png]]');
  });
  it('код и %%комментарии%% — не ссылки', () => {
    const t = '`[[No]]`\n```\n[[No2]]\n```\n%% [[No3]] %%\n[[Yes]]';
    expect(parseLinks(t).map((l) => l.name)).toEqual(['Yes']);
  });
  it('noteName', () => {
    expect(noteName('Career/Projects/Kityz.md')).toBe('Kityz');
    expect(noteName('_System/Attachments/pixel.png')).toBe('pixel.png');
  });
});

describe('resolveLink — таблица', () => {
  const cases: [string, string, string | null][] = [
    // [ссылка, откуда, ожидаемый путь]
    ['Kityz', 'Home.md', 'Career/Projects/Kityz.md'],
    ['kityz', 'Home.md', 'Career/Projects/Kityz.md'],
    ['KITYZ', 'Home.md', 'Career/Projects/Kityz.md'],
    ['Kityz.md', 'Home.md', 'Career/Projects/Kityz.md'],
    ['Projects/Kityz', 'Home.md', 'Career/Projects/Kityz.md'],
    ['Career/Projects/Kityz', 'Home.md', 'Career/Projects/Kityz.md'],
    ['career/projects/kityz.md', 'Home.md', 'Career/Projects/Kityz.md'],
    // дубли имён: ближайший к текущей заметке
    ['Ideas', 'Career/Projects/Kityz.md', 'Career/Ideas.md'],
    ['Ideas', 'Money/Budget Rules & Caps.md', 'Money/Ideas.md'],
    ['Ideas', 'Home.md', 'Career/Ideas.md'],
    ['Welcome', 'Inbox/Other.md', 'Inbox/Welcome.md'],
    ['Welcome', 'Archive/Old/X.md', 'Archive/Old/Welcome.md'],
    ['Welcome', 'Home.md', 'Inbox/Welcome.md'],
    // путь различает дубли
    ['Money/Ideas', 'Career/Projects/Kityz.md', 'Money/Ideas.md'],
    // точное имя файла важнее alias («ideas» — alias другой заметки)
    ['ideas', 'Learning/X.md', 'Career/Ideas.md'],
    // alias
    ['Cats app', 'Home.md', 'Career/Projects/Kityz.md'],
    ['cats APP', 'Home.md', 'Career/Projects/Kityz.md'],
    ['Budget', 'Home.md', 'Money/Budget Rules & Caps.md'],
    // имя с символами
    ['Budget Rules & Caps', 'Home.md', 'Money/Budget Rules & Caps.md'],
    // вложения — с расширением
    ['pixel.png', 'Home.md', '_System/Attachments/pixel.png'],
    ['pixel', 'Home.md', null],
    // неразрешённые
    ['Nope', 'Home.md', null],
    ['Career/Nope', 'Home.md', null],
    // пустое имя — сама заметка ([[#Heading]])
    ['', 'Career/Ideas.md', 'Career/Ideas.md'],
    // обратные слэши как прямые
    ['Projects\\Kityz', 'Home.md', 'Career/Projects/Kityz.md'],
  ];
  it.each(cases)('[[%s]] из %s → %s', (name, from, want) => expect(resolveLink(name, from, FILES)).toBe(want));
  it('#heading, ^block и embed разрешаются по имени', () => {
    const [h, b, e] = parseLinks('[[Kityz#Plan]] [[Budget^x1]] ![[pixel.png]]');
    expect(resolveLink(h!.name, 'Home.md', FILES)).toBe('Career/Projects/Kityz.md');
    expect(resolveLink(b!.name, 'Home.md', FILES)).toBe('Money/Budget Rules & Caps.md');
    expect(resolveLink(e!.name, 'Home.md', FILES)).toBe('_System/Attachments/pixel.png');
  });
});

describe('renameLinkText — меняется только имя', () => {
  it.each([
    ['[[Old]]', '[[New]]'],
    ['[[Old|alias]]', '[[New|alias]]'],
    ['[[Folder/Old#Heading]]', '[[New#Heading]]'],
    ['[[Old^block]]', '[[New^block]]'],
    ['![[Old]]', '![[New]]'],
    ['[[Old#H|a]]', '[[New#H|a]]'],
  ])('%s → %s', (raw, want) => expect(renameLinkText(raw, 'New')).toBe(want));
});

describe('шаблоны', () => {
  // 2026-03-05 09:07:30 UTC = 10:07 в Берлине, четверг
  const p = localParts(Date.UTC(2026, 2, 5, 9, 7, 30), 'Europe/Berlin');
  it('смещения date±N (5.7): январь → декабрь прошлого года, 31-е → последний день', () => {
    const jan = dateParts('2027-01-15');
    expect(renderTemplate('[[{{date-1M:YYYY-MM}} Finance Review]]', { title: '', now: jan })).toBe('[[2026-12 Finance Review]]');
    expect(renderTemplate('{{date+1M}} {{date-2w}} {{date+1y:YYYY}} {{date+20d:DD.MM}}', { title: '', now: dateParts('2026-01-31') })).toBe('2026-02-28 2026-01-17 2027 20.02');
  });
  it('все переменные и форматы', () => {
    expect(renderTemplate('{{title}} {{date}} {{time}}', { title: 'Note', now: p })).toBe('Note 2026-03-05 10:07');
    expect(renderTemplate('{{date:YYYY YY MM M DD D}}', { title: '', now: p })).toBe('2026 26 03 3 05 5');
    expect(renderTemplate('{{date:dddd ddd}} {{time:HH H mm ss}}', { title: '', now: p })).toBe('Thursday Thu 10 10 07 30');
    expect(renderTemplate('{{ DATE:DD.MM.YYYY }}', { title: '', now: p })).toBe('05.03.2026');
  });
  it('ISO-неделя, литералы и локали (5.5)', () => {
    const d = (date: string) => dateParts(date);
    expect(formatDate('GGGG-[W]WW', d('2026-12-28'))).toBe('2026-W53');
    expect(formatDate('GGGG-[W]WW', d('2027-01-03'))).toBe('2026-W53');
    expect(formatDate('GGGG-[W]WW', d('2027-01-04'))).toBe('2027-W01');
    expect(formatDate('GGGG-[W]W', d('2026-10-06'))).toBe('2026-W41');
    expect(formatDate('dddd, D MMMM YYYY', d('2026-10-06'))).toBe('Tuesday, 6 October 2026');
    expect(formatDate('dddd, D MMMM YYYY', d('2026-10-06'), 'ru')).toBe('вторник, 6 октября 2026');
    expect(formatDate('MMMM YYYY', d('2026-10-06'), 'ru')).toBe('октябрь 2026');
    expect(formatDate('dddd, D. MMMM YYYY', d('2026-03-05'), 'de')).toBe('Donnerstag, 5. März 2026');
    expect(renderTemplate('# {{date:GGGG-[W]WW}} Weekly Review', { title: '', now: d('2026-10-11') })).toBe('# 2026-W41 Weekly Review');
  });
  it('неизвестное остаётся как есть', () => {
    expect(formatDate('YYYY-Qo', p)).toBe('2026-Qo');
    expect(renderTemplate('{{title:x}} {{other}}', { title: 'T', now: p })).toBe('{{title:x}} {{other}}');
  });
});

describe('свойства — минимальная правка YAML', () => {
  const t = '---\n# keep me\ntype: atomic\narea: "career"\ntags:\n  - a   # first\n  - b\nlist: [x, y]\nempty:\n---\n\nBody\n';
  const changed = (a: string, b: string) => {
    const x = a.split('\n'), y = b.split('\n');
    let i = 0;
    while (i < x.length && x[i] === y[i]) i++;
    let j = 0;
    while (j < x.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
    return { removed: x.slice(i, x.length - j), added: y.slice(i, y.length - j) };
  };
  it('смена значения — одна строка, кавычки как были', () => {
    expect(changed(t, setProp(t, 'type', 'project'))).toEqual({ removed: ['type: atomic'], added: ['type: project'] });
    expect(changed(t, setProp(t, 'area', 'money'))).toEqual({ removed: ['area: "career"'], added: ['area: "money"'] });
    expect(changed(t, setProp(t, 'list', ['x']))).toEqual({ removed: ['list: [x, y]'], added: ['list: [x]'] });
    expect(changed(t, setProp(t, 'empty', 'v'))).toEqual({ removed: ['empty:'], added: ['empty: v'] });
  });
  it('список: добавить элемент — одна строка, комментарий элемента цел', () => {
    expect(changed(t, setProp(t, 'tags', ['a', 'b', 'c']))).toEqual({ removed: [], added: ['  - c'] });
    expect(changed(t, setProp(t, 'tags', ['b']))).toEqual({ removed: ['  - a   # first'], added: [] });
  });
  it('добавить и удалить ключ', () => {
    expect(changed(t, setProp(t, 'status', 'draft'))).toEqual({ removed: [], added: ['status: draft'] });
    expect(changed(t, deleteProp(t, 'tags'))).toEqual({ removed: ['tags:', '  - a   # first', '  - b'], added: [] });
    expect(changed(t, deleteProp(t, 'empty'))).toEqual({ removed: ['empty:'], added: [] });
  });
  it('комментарии и порядок сохранены', () => {
    const out = setProp(setProp(t, 'type', 'x'), 'new', true);
    expect(out.startsWith('---\n# keep me\ntype: x\narea: "career"\ntags:\n  - a   # first')).toBe(true);
    expect(readProps(out)).toMatchObject({ status: 'ok' });
  });
  it('CRLF и отсутствие frontmatter', () => {
    expect(setProp('---\r\na: 1\r\n---\r\nB', 'b', true)).toBe('---\r\na: 1\r\nb: true\r\n---\r\nB');
    expect(setProp('Body\n', 'type', 'atomic')).toBe('---\ntype: atomic\n---\nBody\n');
  });
  it('битый YAML не трогается', () => {
    const broken = '---\na: [\nb: 2\n---\nBody\n';
    expect(readProps(broken)).toEqual({ status: 'broken' });
    expect(() => setProp(broken, 'b', 3)).toThrow(/can't be parsed/);
    expect(mergeProps(broken, { x: 1 })).toBe(broken);
  });
  it('mergeProps: ключи заметки побеждают, force — всегда', () => {
    const out = mergeProps(t, { type: 'daily', created: 'x', mood: 'ok' }, { created: '2026-10-06' });
    expect(readProps(out)).toMatchObject({ status: 'ok' });
    const props = Object.fromEntries((readProps(out) as { props: { key: string; value: unknown }[] }).props.map((p) => [p.key, p.value]));
    expect(props).toMatchObject({ type: 'atomic', mood: 'ok', created: '2026-10-06' });
  });
});
