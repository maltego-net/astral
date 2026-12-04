// Live preview (5.4), как в Obsidian: документ — исходный markdown, разметка прячется декорациями вне строк с курсором.
// Безопасность (§6): сырой HTML — только текст; ссылки — http/https/mailto/obsidian; внешние картинки — по кнопке;
// картинки vault — PNG/JPEG/WebP/GIF через подписанный /vault/raw; SVG — ссылка на скачивание. Всё — через textContent.
import { foldEffect, foldedRanges, syntaxTree, unfoldEffect } from '@codemirror/language';
import { EditorSelection, EditorState, StateEffect, StateField, type Extension, type Range, type Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { noteName, parseLinks } from '@kityz/core';
import { readProps } from '@kityz/core/frontmatter';
import { toggleTask } from './blocks.ts';

export interface Host {
  /** Путь заметки, которую редактируем. */
  from: string;
  resolve(name: string): string | null;
  open(path: string): void;
  /** Неразрешённая ссылка → новая заметка в папке новых заметок. */
  create(name: string): void;
  /** Подписанная ссылка на байты файла vault. */
  rawUrl(path: string): Promise<string | null>;
  /** Первые строки заметки для карточки `![[Note]]`. */
  peek(path: string): Promise<string | null>;
  openUrl(href: string): void;
}

/** Перерисовать (загрузился список заметок — ссылки поменяли «разрешена / нет»). */
export const refresh = StateEffect.define<null>();

const SAFE = /^(https?:|mailto:|obsidian:)/i;
/** Ссылка, по которой можно перейти, или null (javascript:, data:, vbscript: и прочее — просто текст). */
export function safeHref(url: string): string | null {
  const u = url.trim().replace(/^<(.*)>$/, '$1');
  return SAFE.test(u) ? u : null;
}
/** Без схемы — путь внутри vault. */
const internalPath = (url: string) => {
  const u = url.trim().replace(/^<(.*)>$/, '$1');
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('//')) return null;
  try {
    return decodeURIComponent(u.split('#')[0]!);
  } catch {
    return u.split('#')[0]!;
  }
};
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
/** Как показывать картинку: внешняя (по кнопке), из vault (img), SVG (ссылка на скачивание) или никак. */
export function imageKind(url: string): 'external' | 'vault' | 'svg' | null {
  const u = url.trim().replace(/^<(.*)>$/, '$1');
  if (/^https?:/i.test(u)) return 'external';
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('//')) return null;
  return /\.svg$/i.test(u) ? 'svg' : IMAGE.test(u) ? 'vault' : null;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) => {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

class LinkWidget extends WidgetType {
  readonly label: string;
  readonly name: string;
  readonly target: string | null;
  readonly host: Host;
  constructor(label: string, name: string, target: string | null, host: Host) {
    super();
    this.label = label;
    this.name = name;
    this.target = target;
    this.host = host;
  }
  override eq(o: LinkWidget) {
    return o.label === this.label && o.target === this.target && o.name === this.name;
  }
  toDOM() {
    const a = el('span', this.target ? 'cm-wiki' : 'cm-wiki cm-wiki-missing', this.label);
    a.setAttribute('role', 'link');
    a.title = this.target ? this.target.replace(/\.md$/i, '') : `Create “${this.name}”`;
    a.onclick = (e) => {
      e.preventDefault();
      if (this.target) this.host.open(this.target);
      else this.host.create(this.name);
    };
    return a;
  }
  override ignoreEvent() {
    return true;
  }
}

class CheckWidget extends WidgetType {
  readonly checked: boolean;
  constructor(checked: boolean) {
    super();
    this.checked = checked;
  }
  override eq(o: CheckWidget) {
    return o.checked === this.checked;
  }
  toDOM(view: EditorView) {
    const i = el('input', 'cm-task');
    i.type = 'checkbox';
    i.checked = this.checked;
    i.setAttribute('aria-label', this.checked ? 'Done' : 'To do');
    i.onmousedown = (e) => e.preventDefault();
    i.onclick = (e) => {
      e.preventDefault();
      const spec = toggleTask(view.state, view.posAtDOM(i));
      if (spec) view.dispatch(spec);
    };
    return i;
  }
  override ignoreEvent() {
    return true;
  }
}

class TextWidget extends WidgetType {
  readonly text: string;
  readonly cls: string;
  constructor(text: string, cls: string) {
    super();
    this.text = text;
    this.cls = cls;
  }
  override eq(o: TextWidget) {
    return o.text === this.text && o.cls === this.cls;
  }
  toDOM() {
    return el('span', this.cls, this.text);
  }
}

/** Картинка из vault по подписанной ссылке. */
class VaultImage extends WidgetType {
  readonly path: string;
  readonly alt: string;
  readonly host: Host;
  constructor(path: string, alt: string, host: Host) {
    super();
    this.path = path;
    this.alt = alt;
    this.host = host;
  }
  override eq(o: VaultImage) {
    return o.path === this.path && o.alt === this.alt;
  }
  toDOM() {
    const box = el('span', 'cm-img');
    const img = el('img', '');
    img.alt = this.alt || noteName(this.path);
    img.loading = 'lazy';
    box.append(img);
    void this.host.rawUrl(this.path).then((u) => {
      if (u) img.src = u;
      else box.replaceChildren(el('span', 'cm-wiki cm-wiki-missing', noteName(this.path)));
    });
    return box;
  }
}

/** SVG и прочие файлы — ссылка на скачивание (не <img>: SVG может нести скрипты). */
class FileWidget extends WidgetType {
  readonly path: string;
  readonly host: Host;
  constructor(path: string, host: Host) {
    super();
    this.path = path;
    this.host = host;
  }
  override eq(o: FileWidget) {
    return o.path === this.path;
  }
  toDOM() {
    const a = el('span', 'cm-wiki cm-file', `⤓ ${noteName(this.path)}`);
    a.setAttribute('role', 'link');
    a.onclick = () => void this.host.rawUrl(this.path).then((u) => u && this.host.openUrl(u));
    return a;
  }
  override ignoreEvent() {
    return true;
  }
}

/** Внешняя картинка — только по нажатию (утечка IP и трекинг); загруженные в этой сессии — сразу. */
const loadedExternal = new Set<string>();
class ExternalImage extends WidgetType {
  readonly url: string;
  readonly alt: string;
  constructor(url: string, alt: string) {
    super();
    this.url = url;
    this.alt = alt;
  }
  override eq(o: ExternalImage) {
    return o.url === this.url;
  }
  toDOM() {
    const img = () => {
      const i = el('img', '');
      i.alt = this.alt;
      i.referrerPolicy = 'no-referrer';
      i.src = this.url;
      return i;
    };
    const box = el('span', 'cm-img');
    if (loadedExternal.has(this.url)) box.append(img());
    else {
      const b = el('button', 'cm-load', 'Load external image');
      b.type = 'button';
      b.title = this.url;
      b.onmousedown = (e) => e.preventDefault();
      b.onclick = () => (loadedExternal.add(this.url), box.replaceChildren(img()));
      box.append(b);
    }
    return box;
  }
  override ignoreEvent() {
    return true;
  }
}

/** `![[Note]]` — карточка с первыми строками, без редактирования внутри. */
class NoteCard extends WidgetType {
  readonly path: string;
  readonly host: Host;
  constructor(path: string, host: Host) {
    super();
    this.path = path;
    this.host = host;
  }
  override eq(o: NoteCard) {
    return o.path === this.path;
  }
  toDOM() {
    const card = el('span', 'cm-embed');
    card.setAttribute('role', 'link');
    const body = el('span', 'cm-embed-body', '…');
    card.append(el('span', 'cm-embed-title', noteName(this.path)), body);
    void this.host.peek(this.path).then((t) => (body.textContent = t ?? 'Can’t load this note'));
    card.onclick = () => this.host.open(this.path);
    return card;
  }
  override ignoreEvent() {
    return true;
  }
}

const CALLOUT = /^(\s*>\s*)\[!([\w-]+)\]([+-]?)[ \t]*(.*)$/;

/** Диапазон сворачивания callout: от конца первой строки до конца цитаты. */
function calloutFold(doc: Text, lineNo: number): { from: number; to: number } | null {
  let last = lineNo;
  while (last < doc.lines && /^\s*>/.test(doc.line(last + 1).text)) last++;
  return last > lineNo ? { from: doc.line(lineNo).to, to: doc.line(last).to } : null;
}

class CalloutHead extends WidgetType {
  readonly type: string;
  readonly fold: string;
  readonly label: string;
  constructor(type: string, fold: string, label: string) {
    super();
    this.type = type;
    this.fold = fold;
    this.label = label;
  }
  override eq(o: CalloutHead) {
    return o.type === this.type && o.fold === this.fold && o.label === this.label;
  }
  toDOM(view: EditorView) {
    const head = el('span', 'cm-callout-head');
    // без значка: тип callout словом, как заголовок по умолчанию в Obsidian
    head.append(el('span', 'cm-callout-label', this.label || this.type.replace(/^./, (c) => c.toUpperCase())));
    if (this.fold) {
      const b = el('button', 'cm-callout-fold', '▾');
      b.type = 'button';
      b.setAttribute('aria-label', 'Collapse or expand');
      b.onmousedown = (e) => e.preventDefault();
      b.onclick = () => {
        const line = view.state.doc.lineAt(view.posAtDOM(head));
        const r = calloutFold(view.state.doc, line.number);
        if (!r) return;
        let folded = false;
        foldedRanges(view.state).between(r.from, r.from, (a) => void (folded ||= a === r.from));
        view.dispatch({ effects: folded ? unfoldEffect.of(r) : foldEffect.of(r) });
      };
      head.append(b);
    }
    return head;
  }
  override ignoreEvent() {
    return true;
  }
}

class TableWidget extends WidgetType {
  readonly src: string;
  constructor(src: string) {
    super();
    this.src = src;
  }
  override eq(o: TableWidget) {
    return o.src === this.src;
  }
  toDOM(view: EditorView) {
    const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
    const rows = this.src.split('\n').filter((r) => r.trim());
    const wrap = el('div', 'cm-table');
    const table = el('table', '');
    const head = el('tr', '');
    for (const c of cells(rows[0] ?? '')) head.append(el('th', '', c));
    table.append(el('thead', ''), el('tbody', ''));
    table.tHead!.append(head);
    for (const r of rows.slice(2)) {
      const tr = el('tr', '');
      for (const c of cells(r)) tr.append(el('td', '', c));
      table.tBodies[0]!.append(tr);
    }
    wrap.append(table);
    wrap.title = 'Tap to edit as text';
    wrap.onclick = () => {
      view.dispatch({ selection: EditorSelection.cursor(view.posAtDOM(wrap)) });
      view.focus();
    };
    return wrap;
  }
  override ignoreEvent() {
    return true;
  }
}

const HIDE = Decoration.replace({});
const mark = (cls: string, attributes?: Record<string, string>) => Decoration.mark({ class: cls, ...(attributes && { attributes }) });

function build(view: EditorView, host: Host): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const active = new Set<number>();
  if (view.hasFocus) for (const r of state.selection.ranges) for (let l = doc.lineAt(r.from).number, e = doc.lineAt(r.to).number; l <= e; l++) active.add(l);
  const on = (pos: number) => active.has(doc.lineAt(pos).number);
  const out: Range<Decoration>[] = [];
  const add = (d: Decoration, from: number, to: number) => void (from < to && out.push(d.range(from, to)));
  const hide = (from: number, to: number) => add(HIDE, from, to);
  const widget = (w: WidgetType, from: number, to: number) => out.push(Decoration.replace({ widget: w }).range(from, to));
  const line = (cls: string, pos: number) => out.push(Decoration.line({ class: cls }).range(doc.lineAt(pos).from));
  let coveredTo = -1; // до сюда текст заменён виджетом (голова callout) — разметку внутри не прячем

  const vr = view.visibleRanges;
  if (!vr.length) return Decoration.none;
  const from = vr[0]!.from, to = vr[vr.length - 1]!.to;
  syntaxTree(state).iterate({
    from,
    to,
    enter: (n) => {
      const name = n.name;
      const text = () => doc.sliceString(n.from, n.to);
      if (/^ATXHeading\d$/.test(name) || /^SetextHeading\d$/.test(name)) return void line(`cm-h cm-h${name.slice(-1)}`, n.from);
      switch (name) {
        case 'Frontmatter':
        case 'Table':
          return false; // их показывает blockField
        case 'HeaderMark': {
          if (on(n.from) || !n.node.parent?.name.startsWith('ATX')) return;
          const ln = doc.lineAt(n.from);
          if (n.from === ln.from) hide(n.from, Math.min(n.to + 1, ln.to));
          else hide(n.from, n.to);
          return;
        }
        case 'Emphasis':
          return void add(mark('cm-em'), n.from, n.to);
        case 'StrongEmphasis':
          return void add(mark('cm-strong'), n.from, n.to);
        case 'Strikethrough':
          return void add(mark('cm-strike'), n.from, n.to);
        case 'Highlight':
          return void add(mark('cm-hl'), n.from, n.to);
        case 'InlineCode':
          return void add(mark('cm-icode'), n.from, n.to);
        case 'EmphasisMark':
        case 'StrikethroughMark':
        case 'HighlightMark':
          return void (on(n.from) || hide(n.from, n.to));
        case 'CodeMark':
          if (n.node.parent?.name === 'InlineCode') return void (on(n.from) || hide(n.from, n.to));
          return void add(mark('cm-fence'), n.from, n.to);
        case 'CodeInfo':
          return void add(mark('cm-fence'), n.from, n.to);
        case 'Escape':
          return void (on(n.from) || hide(n.from, n.from + 1));
        case 'Comment':
          add(mark('cm-comment'), n.from, n.to);
          return false;
        case 'Math':
          add(mark('cm-math'), n.from, n.to);
          return false;
        case 'Tag':
          return void add(mark('cm-tag'), n.from, n.to);
        case 'HTMLTag':
        case 'HTMLBlock':
        case 'CommentBlock':
        case 'ProcessingInstructionBlock':
          add(mark('cm-html'), n.from, n.to); // сырой HTML — как текст, никогда не рендерится
          return false;
        case 'FencedCode': {
          const a = doc.lineAt(n.from).number, b = doc.lineAt(n.to).number;
          for (let i = a; i <= b; i++) line(`cm-code${i === a ? ' cm-code-first' : ''}${i === b ? ' cm-code-last' : ''}`, doc.line(i).from);
          return;
        }
        case 'HorizontalRule':
          if (!on(n.from)) widget(new TextWidget('', 'cm-hr'), n.from, n.to);
          return false;
        case 'Blockquote': {
          const first = doc.lineAt(n.from);
          const m = CALLOUT.exec(first.text);
          const a = first.number, b = doc.lineAt(n.to).number;
          for (let i = a; i <= b; i++) line(m ? `cm-callout cm-c-${m[2]!.toLowerCase()}${i === a ? ' cm-callout-first' : ''}` : 'cm-quote', doc.line(i).from);
          if (m && !on(n.from) && n.from >= coveredTo) {
            const end = first.from + m[1]!.length + `[!${m[2]}]${m[3]}`.length;
            const gap = /^[ \t]*/.exec(first.text.slice(end - first.from))![0].length;
            const label = m[4]!.trim() ? '' : m[2]!.charAt(0).toUpperCase() + m[2]!.slice(1).toLowerCase();
            widget(new CalloutHead(m[2]!, m[3]!, label), first.from, end + gap);
            coveredTo = end + gap;
          }
          return;
        }
        case 'QuoteMark': {
          if (on(n.from) || n.from < coveredTo) return;
          hide(n.from, doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to);
          return;
        }
        case 'ListMark': {
          if (on(n.from)) return;
          const task = n.node.parent?.getChild('Task');
          if (task) hide(n.from, task.from);
          else if (/^[-*+]$/.test(text())) widget(new TextWidget('•', 'cm-bullet'), n.from, n.to);
          return;
        }
        case 'TaskMarker': {
          const checked = /^\[[xX]\]$/.test(text());
          const task = n.node.parent;
          if (checked && task) add(mark('cm-done'), n.to, task.to);
          if (!on(n.from)) widget(new CheckWidget(checked), n.from, n.to);
          return;
        }
        case 'WikiLink': {
          const l = parseLinks(text())[0];
          if (!l) return false;
          const target = host.resolve(l.name);
          if (on(n.from) || n.from < coveredTo) {
            add(mark(target ? 'cm-wiki-raw' : 'cm-wiki-raw cm-wiki-missing'), n.from, n.to);
            return false;
          }
          if (l.embed) {
            const kind = target ? imageKind(target) : null;
            if (target && kind === 'vault') widget(new VaultImage(target, l.alias ?? '', host), n.from, n.to);
            else if (target && kind === 'svg') widget(new FileWidget(target, host), n.from, n.to);
            else if (target && /\.md$/i.test(target)) widget(new NoteCard(target, host), n.from, n.to);
            else if (target) widget(new FileWidget(target, host), n.from, n.to);
            else widget(new LinkWidget(l.name, l.name, null, host), n.from, n.to);
            return false;
          }
          const label = l.alias ?? [l.name || noteName(host.from), l.heading, l.block && `^${l.block}`].filter(Boolean).join(' › ');
          widget(new LinkWidget(label, l.name, target, host), n.from, n.to);
          return false;
        }
        case 'Link': {
          const url = n.node.getChild('URL');
          const marks = n.node.getChildren('LinkMark');
          if (!url || marks.length < 2) return false; // [text] без адреса, [!callout] — как есть
          const raw = doc.sliceString(url.from, url.to);
          const href = safeHref(raw);
          const note = href ? null : internalPath(raw);
          if (!href && !note) return false; // javascript:, data:, vbscript: — просто текст
          const a = marks[0]!.to, b = marks[1]!.from;
          add(mark(href ? 'cm-link' : 'cm-link cm-link-note', href ? { 'data-href': href } : { 'data-note': note! }), a, b);
          if (!on(n.from) && n.from >= coveredTo) (hide(n.from, a), hide(b, n.to));
          return false;
        }
        case 'Image': {
          const url = n.node.getChild('URL');
          if (!url || on(n.from)) return false;
          const raw = doc.sliceString(url.from, url.to);
          const alt = /^!\[([^\]]*)\]/.exec(text())?.[1] ?? '';
          const kind = imageKind(raw);
          if (kind === 'external') widget(new ExternalImage(raw.trim().replace(/^<(.*)>$/, '$1'), alt), n.from, n.to);
          else if (kind) {
            const p = internalPath(raw);
            const target = p ? (host.resolve(p) ?? null) : null;
            if (target) widget(kind === 'vault' ? new VaultImage(target, alt, host) : new FileWidget(target, host), n.from, n.to);
          }
          return false;
        }
        case 'URL': {
          const parent = n.node.parent?.name;
          if (parent === 'Link' || parent === 'Image') return;
          const href = safeHref(text());
          if (href) add(mark('cm-link', { 'data-href': href }), n.from, n.to);
          return;
        }
      }
    },
  });
  // ^block-id в конце строки — приглушённо
  for (let pos = from; pos <= to; ) {
    const ln = doc.lineAt(pos);
    const m = /(?:^|\s)(\^[A-Za-z0-9-]+)\s*$/.exec(ln.text);
    if (m) add(mark('cm-blockid'), ln.to - m[0].length + m[0].indexOf('^'), ln.to);
    pos = ln.to + 1;
  }
  return Decoration.set(out, true);
}

/** Конец закрывающей `---` frontmatter или -1. */
function fmEnd(doc: Text): number {
  if (doc.lines < 2 || doc.line(1).text !== '---') return -1;
  for (let i = 2; i <= Math.min(doc.lines, 400); i++) if (doc.line(i).text === '---') return doc.line(i).to;
  return -1;
}
let lastFm = { src: '', ok: false };
/** Frontmatter спрятан (его правит панель свойств), если YAML разбирается; битый — виден как текст. */
export function hiddenFrontmatter(doc: Text): number {
  const end = fmEnd(doc);
  if (end < 0) return -1;
  const src = doc.sliceString(0, end);
  if (src !== lastFm.src) lastFm = { src, ok: readProps(`${src}\n`).status === 'ok' };
  return lastFm.ok ? end : -1;
}

const fmField = StateField.define<DecorationSet>({
  create: (s) => fmDeco(s),
  update: (v, tr) => (tr.docChanged ? fmDeco(tr.state) : v),
  provide: (f) => [EditorView.decorations.from(f), EditorView.atomicRanges.of((view) => view.state.field(f))],
});
function fmDeco(state: EditorState): DecorationSet {
  const end = hiddenFrontmatter(state.doc);
  return end < 0 ? Decoration.none : Decoration.set([Decoration.replace({ block: true }).range(0, end)]);
}
/** Курсор не встаёт перед спрятанным frontmatter (иначе ввод сломает YAML). */
const keepOutOfFrontmatter = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection) return tr;
  const end = hiddenFrontmatter(tr.newDoc);
  if (end < 0 || tr.selection.main.head > end) return tr;
  return [tr, { selection: EditorSelection.cursor(Math.min(end + 1, tr.newDoc.length)), sequential: true }];
});

/** Таблицы — виджетом, пока курсор не внутри (block-декорации — только из StateField). */
const tableField = StateField.define<DecorationSet>({
  create: (s) => tables(s),
  update: (v, tr) => (tr.docChanged || tr.selection || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? tables(tr.state) : v),
  provide: (f) => EditorView.decorations.from(f),
});
const CONTAINERS = new Set(['Document', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem']);
function tables(state: EditorState): DecorationSet {
  const sel = state.selection.main;
  const out: Range<Decoration>[] = [];
  syntaxTree(state).iterate({
    enter: (n) => {
      if (n.name === 'Table') {
        if (!(sel.from <= n.to && sel.to >= n.from)) out.push(Decoration.replace({ block: true, widget: new TableWidget(state.sliceDoc(n.from, n.to)) }).range(n.from, n.to));
        return false;
      }
      return CONTAINERS.has(n.name);
    },
  });
  return Decoration.set(out);
}

/** Свёрнутые при открытии callout `> [!x]-`. */
export function initialFolds(doc: Text) {
  const out: { from: number; to: number }[] = [];
  for (let i = 1; i <= doc.lines; i++) {
    const m = CALLOUT.exec(doc.line(i).text);
    if (m?.[3] === '-') {
      const r = calloutFold(doc, i);
      if (r) out.push(r);
    }
  }
  return out.map((r) => foldEffect.of(r));
}

export function livePreview(host: Host): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view, host);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || syntaxTree(u.state) !== syntaxTree(u.startState) || u.transactions.some((t) => t.effects.some((e) => e.is(refresh))))
          this.decorations = build(u.view, host);
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [
    plugin,
    fmField,
    keepOutOfFrontmatter,
    tableField,
    EditorView.domEventHandlers({
      mousedown(e, view) {
        const a = (e.target as HTMLElement).closest<HTMLElement>('.cm-link');
        if (!a || e.button !== 0) return false;
        const lineNo = view.state.doc.lineAt(view.posAtDOM(a)).number;
        const editing = view.hasFocus && view.state.selection.ranges.some((r) => view.state.doc.lineAt(r.head).number === lineNo);
        if (editing && !(e.ctrlKey || e.metaKey)) return false;
        e.preventDefault();
        if (a.dataset.href) host.openUrl(a.dataset.href);
        else if (a.dataset.note) {
          const t = host.resolve(a.dataset.note);
          if (t) host.open(t);
          else host.create(noteName(a.dataset.note));
        }
        return true;
      },
    }),
  ];
}
