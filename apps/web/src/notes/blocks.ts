// Блоки поверх текста (5.4): блок — это диапазон строк (абзац, элемент списка с детьми, цитата/callout, код, таблица).
// Все операции — минимальные правки текста: меняются только строки, которые реально затронуты (метрики notes:fidelity).
import { EditorSelection, type ChangeSpec, type EditorState, type TransactionSpec } from '@codemirror/state';

export interface Block {
  /** Номера строк с 1, включительно. */
  first: number;
  last: number;
  kind: 'paragraph' | 'list' | 'quote' | 'code' | 'table' | 'heading' | 'rule' | 'blank';
}

const LIST = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s+)?/;
const indentOf = (s: string) => /^\s*/.exec(s)![0].replace(/\t/g, '    ').length;

/** Блок, содержащий строку `n`. */
export function blockAt(state: EditorState, n: number): Block {
  const doc = state.doc;
  const text = (i: number) => doc.line(i).text;
  const t = text(n);
  if (!t.trim()) return { first: n, last: n, kind: 'blank' };
  // код: ищем открывающую ``` выше (счётчик ограждений с начала документа)
  let open = 0;
  for (let i = 1; i <= doc.lines; i++) {
    if (/^\s*(```|~~~)/.test(text(i))) {
      if (!open) open = i;
      else {
        if (n >= open && n <= i) return { first: open, last: i, kind: 'code' };
        open = 0;
      }
    }
    if (i > n && !open) break;
  }
  if (open && n >= open) return { first: open, last: doc.lines, kind: 'code' };
  if (/^#{1,6}\s/.test(t)) return { first: n, last: n, kind: 'heading' };
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(t)) return { first: n, last: n, kind: 'rule' };
  const run = (test: (s: string) => boolean, kind: Block['kind']): Block => {
    let a = n, b = n;
    while (a > 1 && test(text(a - 1))) a--;
    while (b < doc.lines && test(text(b + 1))) b++;
    return { first: a, last: b, kind };
  };
  if (/^\s*>/.test(t)) return run((s) => /^\s*>/.test(s), 'quote');
  if (/^\s*\|/.test(t)) return run((s) => /^\s*\|/.test(s), 'table');
  if (LIST.test(t)) {
    // элемент списка с детьми: строки глубже по отступу (и пустые между ними)
    const ind = indentOf(t);
    let b = n;
    while (b < doc.lines) {
      const s = text(b + 1);
      if (s.trim() && indentOf(s) <= ind) break;
      if (!s.trim() && !(b + 2 <= doc.lines && text(b + 2).trim() && indentOf(text(b + 2)) > ind)) break;
      b++;
    }
    return { first: n, last: b, kind: 'list' };
  }
  // строка-продолжение элемента списка (отступ под ним) — блок этого элемента
  if (/^\s+\S/.test(t)) {
    for (let i = n - 1; i >= 1 && text(i).trim(); i--) if (LIST.test(text(i)) && indentOf(text(i)) < indentOf(t)) return blockAt(state, i);
  }
  return run((s) => !!s.trim() && !LIST.test(s) && !/^\s*(>|\||#{1,6}\s|```|~~~)/.test(s), 'paragraph');
}

const eolOf = (state: EditorState) => state.lineBreak;
const range = (state: EditorState, b: Block) => ({ from: state.doc.line(b.first).from, to: state.doc.line(b.last).to });

/**
 * Переместить блок так, чтобы он начинался перед строкой `target` (или в конец при target > lines).
 * Правка — вырезать строки блока и вставить их в новом месте; остальные строки не меняются.
 */
export function moveBlock(state: EditorState, b: Block, target: number): TransactionSpec | null {
  const doc = state.doc;
  if (target >= b.first && target <= b.last + 1) return null;
  const { from, to } = range(state, b);
  const text = doc.sliceString(from, to);
  const nl = eolOf(state);
  // удаляем блок вместе с его переводом строки (последний блок — с предыдущим)
  const del = b.last < doc.lines ? { from, to: to + nl.length } : { from: Math.max(0, from - nl.length), to };
  let changes: ChangeSpec[];
  let at: number;
  if (target > doc.lines) {
    at = doc.length;
    changes = [del, { from: at, insert: nl + text }];
  } else {
    at = doc.line(target).from;
    changes = [del, { from: at, insert: text + nl }];
  }
  const set = state.changes(changes);
  const anchor = set.mapPos(at, -1) + (target > doc.lines ? nl.length : 0);
  return { changes: set, selection: EditorSelection.cursor(anchor), scrollIntoView: true, userEvent: 'move.block' };
}

export function duplicateBlock(state: EditorState, b: Block): TransactionSpec {
  const { from, to } = range(state, b);
  return { changes: { from: to, insert: eolOf(state) + state.doc.sliceString(from, to) }, userEvent: 'input.duplicate' };
}

export function deleteBlock(state: EditorState, b: Block): TransactionSpec {
  const { from, to } = range(state, b);
  const nl = eolOf(state).length;
  return { changes: b.last < state.doc.lines ? { from, to: to + nl } : { from: Math.max(0, from - nl), to }, userEvent: 'delete.block' };
}

export type TurnInto = 'paragraph' | 'h1' | 'h2' | 'h3' | 'todo' | 'bullet' | 'numbered' | 'quote';
const PREFIX: Record<TurnInto, string> = { paragraph: '', h1: '# ', h2: '## ', h3: '### ', todo: '- [ ] ', bullet: '- ', numbered: '1. ', quote: '> ' };

/** Префикс строки без разметки блока: `## `, `- [ ] `, `1. `, `> ` (отступ остаётся). */
function stripPrefix(line: string): { indent: string; rest: string } {
  const indent = /^\s*/.exec(line)![0];
  let rest = line.slice(indent.length);
  rest = rest.replace(/^#{1,6}\s+/, '').replace(/^>\s?/, '').replace(/^([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '');
  return { indent, rest };
}

/** Строка в виде `kind` (номер — для нумерованного списка). */
export function lineAs(text: string, kind: TurnInto, n = 1): string {
  const { indent, rest } = stripPrefix(text);
  return (kind.startsWith('h') ? '' : indent) + (kind === 'numbered' ? `${n}. ` : PREFIX[kind]) + rest;
}

/** «Превратить в…» для строк блока: меняется только префикс каждой непустой строки (пустая одиночная — тоже). */
export function turnInto(state: EditorState, b: Block, kind: TurnInto): TransactionSpec {
  const changes: ChangeSpec[] = [];
  let n = 1;
  for (let i = b.first; i <= b.last; i++) {
    const line = state.doc.line(i);
    if (!line.text.trim() && b.first !== b.last) continue;
    const next = lineAs(line.text, kind, n++);
    if (next !== line.text) changes.push({ from: line.from, to: line.to, insert: next });
  }
  const one = b.first === b.last ? state.doc.line(b.first) : null;
  return { changes, ...(one && { selection: EditorSelection.cursor(one.from + lineAs(one.text, kind).length) }), userEvent: 'input.turn' };
}

/** Клик по чекбоксу: `[ ]` ↔ `[x]` — один символ. `pos` — начало `[`. */
export function toggleTask(state: EditorState, pos: number): TransactionSpec | null {
  const s = state.doc.sliceString(pos, pos + 3);
  if (!/^\[[ xX]\]$/.test(s)) return null;
  return { changes: { from: pos + 1, to: pos + 2, insert: s[1] === ' ' ? 'x' : ' ' }, userEvent: 'input.toggle' };
}

/** Enter в списке и цитате: продолжить разметку; пустой элемент — выйти из списка. */
export function continueMarkup(state: EditorState): TransactionSpec | null {
  const sel = state.selection.main;
  if (!sel.empty) return null;
  const line = state.doc.lineAt(sel.head);
  if (sel.head !== line.to && !/^\s*$/.test(line.text.slice(sel.head - line.from))) return null;
  const m = LIST.exec(line.text);
  const q = /^(\s*>\s?)/.exec(line.text);
  const nl = state.lineBreak;
  if (m) {
    if (line.text.slice(m[0].length).trim() === '') return { changes: { from: line.from, to: line.to, insert: '' }, userEvent: 'delete' };
    const num = /^\d+/.exec(m[2]!);
    const marker = num ? `${Number(num[0]) + 1}${m[2]!.slice(num[0].length)}` : m[2]!;
    const insert = `${nl}${m[1]}${marker}${m[3]}${m[4] ? '[ ] ' : ''}`;
    return { changes: { from: sel.head, insert }, selection: EditorSelection.cursor(sel.head + insert.length), scrollIntoView: true, userEvent: 'input' };
  }
  if (q) {
    if (line.text.slice(q[0].length).trim() === '') return { changes: { from: line.from, to: line.to, insert: '' }, userEvent: 'delete' };
    const insert = nl + q[1]!.replace(/\s*$/, ' ');
    return { changes: { from: sel.head, insert }, selection: EditorSelection.cursor(sel.head + insert.length), scrollIntoView: true, userEvent: 'input' };
  }
  return null;
}

/** Обернуть выделение (`**`, `*`, `` ` ``, `==`); без выделения — вставить пару и встать внутрь. */
export function wrap(state: EditorState, mark: string): TransactionSpec {
  return state.changeByRange((r) => {
    const text = state.sliceDoc(r.from, r.to);
    if (text.startsWith(mark) && text.endsWith(mark) && text.length >= mark.length * 2)
      return { changes: { from: r.from, to: r.to, insert: text.slice(mark.length, -mark.length) }, range: EditorSelection.range(r.from, r.to - mark.length * 2) };
    return { changes: [{ from: r.from, insert: mark }, { from: r.to, insert: mark }], range: EditorSelection.range(r.from + mark.length, r.to + mark.length) };
  });
}
