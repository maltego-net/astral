// Редактор заметки (5.4): CodeMirror 6 над исходным markdown. Слэш-меню и [[автодополнение]], ручка блока
// (перетащить / меню), Enter продолжает списки. Документ — тот же текст, что на диске: сериализации нет.
import { autocompletion, startCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from '@codemirror/commands';
import { codeFolding, indentUnit, syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, keymap, type ViewUpdate } from '@codemirror/view';
import { noteName, type LinkTarget } from '@kityz/core';
import { blockAt, continueMarkup, lineAs, moveBlock, turnInto, wrap, type Block, type TurnInto } from './blocks.ts';
import { highlight, markdownLanguage } from './md.ts';
import { hiddenFrontmatter, initialFolds, livePreview, type Host } from './preview.ts';

export interface EditorHost extends Host {
  names(): readonly LinkTarget[];
  read(path: string): Promise<string | null>;
  /** «Insert template» в позицию курсора (выбор шаблона — в React). */
  pickTemplate(at: number): void;
  blockMenu(b: Block, rect: DOMRect): void;
}

/** Телефон: касание или узкий экран (эмуляция iPhone в Chromium не всегда даёт pointer: coarse). */
const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse), (max-width: 700px)').matches;
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const inCode = (state: EditorState, pos: number) => {
  for (let n: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent)
    if (/^(FencedCode|InlineCode|CodeBlock|Frontmatter)$/.test(n.name)) return true;
  return false;
};

// ---- слэш-меню ----

type SlashRun = (view: EditorView, from: number, to: number) => void;
/** Убрать `/запрос` и превратить строку — одной правкой. */
const turn = (kind: TurnInto): SlashRun => (view, from, to) => {
  const line = view.state.doc.lineAt(from);
  const next = lineAs(line.text.slice(0, from - line.from) + line.text.slice(to - line.from), kind);
  view.dispatch({ changes: { from: line.from, to: line.to, insert: next }, selection: EditorSelection.cursor(line.from + next.length), userEvent: 'input.complete' });
};
const insert = (text: string, cursor = text.length): SlashRun => (view, from, to) =>
  view.dispatch({ changes: { from, to, insert: text }, selection: EditorSelection.cursor(from + cursor), userEvent: 'input.complete' });
const ownLine = (text: string): SlashRun => (view, from, to) => {
  const line = view.state.doc.lineAt(from);
  const before = line.text.slice(0, from - line.from).trim() ? view.state.lineBreak : '';
  const prev = line.number > 1 && view.state.doc.line(line.number - 1).text.trim() && !before ? view.state.lineBreak : '';
  insert(`${before}${prev}${text}`)(view, from, to);
};
const CALLOUTS = ['note', 'info', 'tip', 'goal', 'todo', 'warning', 'danger', 'success', 'question', 'quote', 'example', 'abstract', 'bug', 'failure'];

function slashSource(host: EditorHost) {
  const items: { label: string; detail?: string; run: SlashRun }[] = [
    { label: 'Heading 1', run: turn('h1') },
    { label: 'Heading 2', run: turn('h2') },
    { label: 'Heading 3', run: turn('h3') },
    { label: 'To-do', run: turn('todo') },
    { label: 'Bullet list', run: turn('bullet') },
    { label: 'Numbered list', run: turn('numbered') },
    { label: 'Quote', run: turn('quote') },
    ...CALLOUTS.map((c) => ({ label: `Callout: ${c}`, run: insert(`> [!${c}] `) })),
    { label: 'Code', run: (v: EditorView, f: number, t: number) => ownLine('```\n\n```')(v, f, t) },
    { label: 'Table', run: ownLine('| Column | Column |\n| --- | --- |\n|  |  |') },
    { label: 'Divider', run: ownLine('---\n') },
    {
      label: 'Link to note',
      run: (v, f, t) => {
        insert('[[')(v, f, t);
        startCompletion(v);
      },
    },
    { label: 'Template', detail: 'insert', run: (v, f, t) => (v.dispatch({ changes: { from: f, to: t } }), host.pickTemplate(f)) },
    { label: 'Date', detail: today(), run: (v, f, t) => insert(today())(v, f, t) },
  ];
  return (cx: CompletionContext): CompletionResult | null => {
    const m = cx.matchBefore(/(?:^|\s)\/[\w: -]*$/);
    if (!m) return null;
    const slash = m.from + m.text.indexOf('/');
    if (inCode(cx.state, slash)) return null;
    return {
      from: slash + 1,
      options: items.map(
        (it): Completion => ({
          label: it.label,
          ...(it.detail && { detail: it.detail }),
          apply: (view, _c, _from, to) => it.run(view, slash, to),
        }),
      ),
      validFor: /^[\w: -]*$/,
    };
  };
}

// ---- [[ автодополнение ----

/** Текст ссылки: имя (правило vault), путь без .md — только если имя не уникально. */
export function linkName(path: string, names: readonly LinkTarget[]) {
  const n = noteName(path).toLowerCase();
  return names.filter((f) => noteName(f.path).toLowerCase() === n).length > 1 ? path.replace(/\.md$/i, '') : noteName(path);
}

function wikiSource(host: EditorHost) {
  return async (cx: CompletionContext): Promise<CompletionResult | null> => {
    const m = cx.matchBefore(/!?\[\[[^[\]\n|]*$/);
    if (!m || inCode(cx.state, m.from)) return null;
    const open = m.from + m.text.indexOf('[[') + 2;
    const q = cx.state.sliceDoc(open, cx.pos);
    const close = cx.state.sliceDoc(cx.pos, cx.pos + 2) === ']]' ? '' : ']]';
    const sep = q.search(/[#^]/);
    if (sep < 0) {
      const names = host.names();
      const options = names.flatMap((f): Completion[] => {
        const ins = linkName(f.path, names);
        const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
        return [{ label: noteName(f.path), ...(dir && { detail: dir }), apply: ins + close }, ...(f.aliases ?? []).map((a) => ({ label: a, detail: `→ ${noteName(f.path)}`, apply: `${ins}|${a}${close}` }))];
      });
      return { from: open, options, validFor: /^[^[\]#^|\n]*$/ };
    }
    const block = q[sep] === '^' || q.slice(sep, sep + 2) === '#^';
    const name = q.slice(0, sep);
    const target = name ? host.resolve(name) : host.from;
    const text = target && /\.md$/i.test(target) ? await host.read(target) : null;
    if (!text) return null;
    const list = block ? [...text.matchAll(/\s\^([A-Za-z0-9-]+)\s*$/gm)].map((x) => x[1]!) : [...text.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)].map((x) => x[1]!);
    return { from: open + sep + (q.slice(sep, sep + 2) === '#^' ? 2 : 1), options: [...new Set(list)].map((l) => ({ label: l, apply: l + close })), validFor: /^[^[\]\n|]*$/ };
  };
}

// ---- ручка блока ----

function blockHandle(host: EditorHost): Extension {
  return ViewPlugin.fromClass(
    class {
      handle = document.createElement('button');
      drop = document.createElement('div');
      block: Block | null = null;
      drag: { id: number; y: number; started: boolean; timer: number; target: number | null } | null = null;
      readonly view: EditorView;
      constructor(view: EditorView) {
        this.view = view;
        const h = this.handle;
        h.type = 'button';
        h.className = 'cm-handle';
        h.textContent = '⋮⋮';
        h.setAttribute('aria-label', 'Block: drag to move, tap for menu');
        h.hidden = true;
        this.drop.className = 'cm-drop';
        this.drop.hidden = true;
        view.dom.append(h, this.drop);
        view.contentDOM.addEventListener('mousemove', this.hover);
        view.dom.addEventListener('mouseleave', this.leave);
        h.addEventListener('mousedown', (e) => e.preventDefault()); // не забирать фокус у редактора
        h.addEventListener('pointerdown', this.down);
        h.addEventListener('pointermove', this.move);
        h.addEventListener('pointerup', this.up);
        h.addEventListener('pointercancel', this.cancel);
      }
      top(line: number) {
        const c = this.view.coordsAtPos(this.view.state.doc.line(line).from);
        return c ? c.top - this.view.dom.getBoundingClientRect().top : null;
      }
      show(lineNo: number) {
        if (this.drag) return;
        const b = blockAt(this.view.state, lineNo);
        const top = b.kind === 'blank' ? null : this.top(b.first);
        if (top === null) return void (this.handle.hidden = true);
        this.block = b;
        this.handle.hidden = false;
        this.handle.style.top = `${top}px`;
      }
      hover = (e: MouseEvent) => {
        if (coarse()) return;
        const pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos !== null) this.show(this.view.state.doc.lineAt(pos).number);
      };
      leave = (e: MouseEvent) => {
        if (!this.drag && !coarse() && !(e.relatedTarget instanceof Node && this.view.dom.contains(e.relatedTarget))) this.handle.hidden = true;
      };
      update(u: ViewUpdate) {
        if (coarse()) {
          if (u.selectionSet || u.focusChanged || u.docChanged || u.geometryChanged) {
            if (u.view.hasFocus) this.show(u.state.doc.lineAt(u.state.selection.main.head).number);
            else if (!this.drag) this.handle.hidden = true;
          }
        } else if (u.docChanged && this.block) this.handle.hidden = true;
      }
      /** Цель броска: перед блоком под пальцем или после него (нижняя половина). */
      target(y: number): number | null {
        const v = this.view;
        const rect = v.contentDOM.getBoundingClientRect();
        const pos = v.posAtCoords({ x: rect.left + 8, y }, false);
        const doc = v.state.doc;
        const b = blockAt(v.state, doc.lineAt(pos).number);
        const top = v.coordsAtPos(doc.line(b.first).from)?.top ?? y;
        const bottom = v.coordsAtPos(doc.line(b.last).to)?.bottom ?? y;
        return y > (top + bottom) / 2 ? b.last + 1 : b.first;
      }
      down = (e: PointerEvent) => {
        if (!this.block) return;
        this.handle.setPointerCapture(e.pointerId);
        const d = { id: e.pointerId, y: e.clientY, started: false, timer: 0, target: null as number | null };
        // на касании перетаскивание — после удержания, короткий тап — меню
        if (e.pointerType !== 'mouse') d.timer = window.setTimeout(() => ((d.started = true), this.handle.classList.add('dragging'), navigator.vibrate?.(10)), 350);
        this.drag = d;
      };
      move = (e: PointerEvent) => {
        const d = this.drag;
        if (!d || e.pointerId !== d.id) return;
        if (!d.started && e.pointerType === 'mouse' && Math.abs(e.clientY - d.y) > 4) (d.started = true), this.handle.classList.add('dragging');
        if (!d.started) {
          if (Math.abs(e.clientY - d.y) > 8) this.cancel();
          return;
        }
        e.preventDefault();
        d.target = this.target(e.clientY);
        const doc = this.view.state.doc;
        const y = d.target === null ? null : d.target > doc.lines ? (this.view.coordsAtPos(doc.length)?.bottom ?? null) : this.view.coordsAtPos(doc.line(d.target).from)?.top ?? null;
        if (y === null) return;
        this.drop.hidden = false;
        this.drop.style.top = `${y - this.view.dom.getBoundingClientRect().top}px`;
      };
      up = (e: PointerEvent) => {
        const d = this.drag;
        if (!d || e.pointerId !== d.id) return;
        clearTimeout(d.timer);
        const b = this.block;
        this.cancel();
        if (!b) return;
        if (!d.started) return host.blockMenu(b, this.handle.getBoundingClientRect());
        if (d.target === null) return;
        const spec = moveBlock(this.view.state, b, d.target);
        if (spec) this.view.dispatch(spec);
      };
      cancel = () => {
        if (this.drag) clearTimeout(this.drag.timer);
        this.drag = null;
        this.drop.hidden = true;
        this.handle.classList.remove('dragging');
      };
      destroy() {
        this.view.contentDOM.removeEventListener('mousemove', this.hover);
        this.view.dom.removeEventListener('mouseleave', this.leave);
        this.handle.remove();
        this.drop.remove();
      }
    },
  );
}

export interface CreateOptions {
  parent: HTMLElement;
  doc: string;
  readOnly: boolean;
  host: EditorHost;
  onUpdate(u: ViewUpdate): void;
}

export function createEditor(o: CreateOptions): EditorView {
  const fm = hiddenFrontmatter(EditorState.create({ doc: o.doc }).doc);
  const spaces = /^( {2,})([-*+]|\d+[.)])\s/m.test(o.doc) && !/^\t/m.test(o.doc);
  const view = new EditorView({
    parent: o.parent,
    state: EditorState.create({
      doc: o.doc,
      selection: EditorSelection.cursor(fm < 0 ? 0 : Math.min(fm + 1, o.doc.length)),
      extensions: [
        history(),
        keymap.of([
          {
            key: 'Enter',
            run: (v) => {
              const spec = continueMarkup(v.state);
              return !!spec && (v.dispatch(spec), true);
            },
          },
          { key: 'Mod-b', run: (v) => (v.dispatch(wrap(v.state, '**')), true) },
          { key: 'Mod-i', run: (v) => (v.dispatch(wrap(v.state, '*')), true) },
          { key: 'Mod-e', run: (v) => (v.dispatch(wrap(v.state, '`')), true) },
          { key: 'Mod-Shift-h', run: (v) => (v.dispatch(wrap(v.state, '==')), true) },
          { key: 'Tab', run: indentMore, shift: indentLess },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        indentUnit.of(spaces ? '  ' : '\t'),
        EditorState.tabSize.of(4),
        EditorView.lineWrapping,
        // строка ввода не уходит под панель над клавиатурой (iPhone)
        EditorView.scrollMargins.of(() => (coarse() ? { bottom: 72 } : null)),
        markdownLanguage,
        highlight,
        codeFolding({ placeholderText: '…' }),
        livePreview(o.host),
        autocompletion({ override: [slashSource(o.host), wikiSource(o.host)], icons: false, maxRenderedOptions: 40 }),
        blockHandle(o.host),
        EditorState.readOnly.of(o.readOnly),
        EditorView.editable.of(!o.readOnly),
        EditorView.contentAttributes.of({ 'aria-label': 'Note text', autocapitalize: 'sentences', spellcheck: 'true' }),
        EditorView.updateListener.of(o.onUpdate),
      ],
    }),
  });
  const folds = initialFolds(view.state.doc);
  if (folds.length) view.dispatch({ effects: folds });
  return view;
}

/** Заменить документ минимальной правкой (общий префикс и суффикс не трогаются — курсор и история целы). */
export function replaceDoc(view: EditorView, text: string, userEvent = 'input.replace') {
  const cur = view.state.doc.toString();
  if (cur === text) return;
  let a = 0;
  while (a < cur.length && a < text.length && cur[a] === text[a]) a++;
  let b = 0;
  while (b < cur.length - a && b < text.length - a && cur[cur.length - 1 - b] === text[text.length - 1 - b]) b++;
  view.dispatch({ changes: { from: a, to: cur.length - b, insert: text.slice(a, text.length - b) }, userEvent });
}

/** Команды панели над клавиатурой и плавающей панели. */
export const commands = {
  wrap: (v: EditorView, mark: string) => (v.dispatch(wrap(v.state, mark)), v.focus()),
  link: (v: EditorView) => {
    const r = v.state.selection.main;
    const text = v.state.sliceDoc(r.from, r.to);
    v.dispatch({ changes: { from: r.from, to: r.to, insert: `[${text}]()` }, selection: EditorSelection.cursor(r.from + text.length + 3) });
    v.focus();
  },
  insert: (v: EditorView, text: string, complete = false) => {
    v.dispatch(v.state.replaceSelection(text));
    v.focus();
    if (complete) startCompletion(v);
  },
  turn: (v: EditorView, kind: TurnInto) => {
    const n = v.state.doc.lineAt(v.state.selection.main.head).number;
    v.dispatch(turnInto(v.state, { first: n, last: n, kind: 'paragraph' }, kind));
    v.focus();
  },
  indent: (v: EditorView, more: boolean) => ((more ? indentMore : indentLess)(v), v.focus()),
};
