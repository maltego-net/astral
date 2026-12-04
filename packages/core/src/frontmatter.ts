// Свойства заметки (5.4): чтение frontmatter и минимальные правки YAML. Меняется только текст изменённого значения или
// строки ключа — порядок, комментарии, кавычки и стиль списков остальных ключей не трогаются. Битый YAML — не трогаем.
// Отдельный вход `@kityz/core/frontmatter`: yaml не попадает в первую загрузку веба.
import { isMap, isScalar, isSeq, parseDocument, stringify, type Node, type Pair } from 'yaml';

export type PropValue = string | number | boolean | null | PropValue[] | { [k: string]: PropValue };
export type Props = { status: 'none' } | { status: 'broken' } | { status: 'ok'; props: { key: string; value: PropValue }[] };

/** Границы YAML между `---`: from — после первой строки, to — начало закрывающей; eol — стиль файла. */
export function fmRange(text: string): { from: number; to: number; end: number; eol: string } | null {
  const m = /^---(\r?\n)/.exec(text);
  if (!m) return null;
  let i = m[0].length;
  for (;;) {
    const j = text.indexOf('\n', i);
    const line = text.slice(i, j < 0 ? text.length : j).replace(/\r$/, '');
    if (line === '---') return { from: m[0].length, to: i, end: j < 0 ? text.length : j + 1, eol: m[1]! };
    if (j < 0) return null;
    i = j + 1;
  }
}

function load(text: string) {
  const r = fmRange(text);
  if (!r) return null;
  const src = text.slice(r.from, r.to);
  // шаблоны пишут `created: {{date}}` — для YAML это ключ-словарь; предупреждения в консоль не нужны
  const doc = parseDocument(src, { logLevel: 'error' });
  if (doc.errors.length || !(doc.contents === null || isMap(doc.contents))) return { r, src, map: undefined, js: {} };
  return { r, src, map: doc.contents ?? null, js: (doc.toJS() ?? {}) as Record<string, PropValue> };
}

export function readProps(text: string): Props {
  const d = load(text);
  if (!d) return { status: 'none' };
  if (d.map === undefined) return { status: 'broken' };
  return { status: 'ok', props: (d.map?.items ?? []).map((p) => ({ key: keyOf(p), value: d.js[keyOf(p)] ?? null })) };
}

/** Значение одной строкой YAML (как написал бы человек): `a`, `"a: b"`, `3`, `true`, `[a, b]`. */
const inline = (v: PropValue): string => (Array.isArray(v) ? `[${v.map(inline).join(', ')}]` : v === null ? '' : stringify(v, { lineWidth: 0 }).trimEnd());
const lineStart = (s: string, i: number) => s.lastIndexOf('\n', i - 1) + 1;
const lineEnd = (s: string, i: number) => {
  const j = s.indexOf('\n', i);
  return j < 0 ? s.length : j + 1;
};
const keyOf = (p: Pair) => String(isScalar(p.key) ? p.key.value : p.key);

/** Ключ со значением — строки, новый список — блоком с отступом как у соседей (по умолчанию «- a» без отступа). */
function render(key: string, v: PropValue, eol: string, indent = ''): string {
  const k = inline(key);
  if (Array.isArray(v) && v.length) return `${k}:${eol}${v.map((x) => `${indent}- ${inline(x)}${eol}`).join('')}`;
  const s = Array.isArray(v) ? '[]' : inline(v);
  return `${k}:${s ? ` ${s}` : ''}${eol}`;
}

/** Скаляр в том же стиле кавычек, что был. */
function scalarLike(old: Node, v: PropValue): string {
  if (typeof v === 'string' && isScalar(old)) {
    if (old.type === 'QUOTE_DOUBLE') return JSON.stringify(v);
    if (old.type === 'QUOTE_SINGLE') return `'${v.replace(/'/g, "''")}'`;
  }
  return inline(v);
}

/** Поставить значение. Нет frontmatter — создаётся; битый YAML — Error (текст не трогаем). */
export function setProp(text: string, key: string, value: PropValue): string {
  const d = load(text);
  if (!d) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    return `---${eol}${render(key, value, eol)}---${eol}${text}`;
  }
  if (d.map === undefined) throw new Error("Properties can't be parsed");
  const { r, src } = d;
  const at = (i: number) => r.from + i;
  const splice = (a: number, b: number, s: string) => text.slice(0, at(a)) + s + text.slice(at(b));
  const pair = d.map?.items.find((p) => keyOf(p) === key);
  const blockIndent = () => {
    const seq = d.map?.items.map((p) => p.value).find((v) => isSeq(v) && !v.flow && !!v.items.length);
    const first = isSeq(seq) ? (seq.items[0] as Node | undefined) : undefined;
    return first?.range ? /^[ \t]*/.exec(src.slice(lineStart(src, first.range[0])))![0] : '';
  };
  if (!pair) {
    const pre = src && !src.endsWith('\n') ? r.eol : '';
    return splice(src.length, src.length, pre + render(key, value, r.eol, blockIndent()));
  }
  const v = pair.value as Node | null;
  const keyNode = pair.key as Node;
  // скаляр → скаляр: только текст значения (пустое `key:` — с пробелом после двоеточия)
  if (!Array.isArray(value) && (v === null || isScalar(v))) {
    if (v?.range && v.range[1] > v.range[0]) return splice(v.range[0], v.range[1], scalarLike(v, value));
    const colon = src.indexOf(':', keyNode.range![1]);
    const s = inline(value);
    return splice(colon + 1, colon + 1, s ? ` ${s}` : '');
  }
  // список → список: сохранённые элементы — их строки как были (с комментариями), новые — с тем же отступом
  if (Array.isArray(value) && v && isSeq(v)) {
    if (v.flow || !value.length || !v.items.length) return splice(v.range![0], v.range![1], value.length ? `[${value.map(inline).join(', ')}]` : '[]');
    const items = v.items as Node[];
    const from = lineStart(src, items[0]!.range![0]);
    const to = lineEnd(src, items[items.length - 1]!.range![1]);
    const indent = /^[ \t]*/.exec(src.slice(from))![0];
    const line = (n: Node) => src.slice(lineStart(src, n.range![0]), lineEnd(src, n.range![1])).replace(/\r?\n$/, '');
    const old = new Map(items.map((n) => [JSON.stringify(n.toJSON()), line(n)]));
    return splice(from, to, value.map((x) => `${old.get(JSON.stringify(x)) ?? `${indent}- ${inline(x)}`}${r.eol}`).join(''));
  }
  // смена вида значения — строки ключа целиком (YAML между --- всегда кончается переводом строки)
  const from = lineStart(src, keyNode.range![0]);
  const end = v?.range ? Math.max(v.range[1], keyNode.range![1]) : keyNode.range![1];
  return splice(from, lineEnd(src, Math.max(end - 1, from)), render(key, value, r.eol, blockIndent()));
}

/** Удалить ключ: строки от ключа до конца значения. */
export function deleteProp(text: string, key: string): string {
  const d = load(text);
  if (!d) return text;
  if (d.map === undefined) throw new Error("Properties can't be parsed");
  const pair = d.map?.items.find((p) => keyOf(p) === key);
  if (!pair) return text;
  const { r, src } = d;
  const keyNode = pair.key as Node;
  const v = pair.value as Node | null;
  const from = lineStart(src, keyNode.range![0]);
  const end = v?.range ? Math.max(v.range[1], keyNode.range![1]) : keyNode.range![1];
  const to = lineEnd(src, Math.max(end - 1, from));
  return text.slice(0, r.from + from) + text.slice(r.from + to);
}

/** Слить свойства: `add` — только отсутствующие ключи, `force` — всегда. */
export function mergeProps(text: string, add: Record<string, PropValue>, force: Record<string, PropValue> = {}): string {
  const p = readProps(text);
  if (p.status === 'broken') return text;
  const has = new Set(p.status === 'ok' ? p.props.map((x) => x.key) : []);
  let out = text;
  for (const [k, v] of Object.entries(add)) if (!has.has(k) && !(k in force)) out = setProp(out, k, v);
  for (const [k, v] of Object.entries(force)) out = setProp(out, k, v);
  return out;
}

/** Текст без frontmatter (тело). */
export const bodyOf = (text: string) => {
  const r = fmRange(text);
  return r ? text.slice(r.end) : text;
};
