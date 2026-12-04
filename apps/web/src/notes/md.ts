// Язык редактора заметок (5.4): @lezer/markdown + GFM + синтаксис Obsidian (frontmatter, [[wikilinks]], ==highlight==,
// %%comment%%, #теги, $math$). Без @codemirror/lang-markdown: тот тянет HTML/CSS/JS-парсеры, а сырой HTML мы не рендерим.
import { HighlightStyle, Language, StreamLanguage, defineLanguageFacet, syntaxHighlighting, type StreamParser } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { GFM, parseCode, parser as base, type BlockContext, type InlineContext, type Line, type MarkdownConfig } from '@lezer/markdown';
import { css } from '@codemirror/legacy-modes/mode/css';
import { javascript, json, typescript } from '@codemirror/legacy-modes/mode/javascript';
import { python } from '@codemirror/legacy-modes/mode/python';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { html, xml } from '@codemirror/legacy-modes/mode/xml';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';

const PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~\p{P}]/u;

/** Frontmatter `---` … `---` только в самом начале документа (иначе это линия и setext-заголовок). */
const Frontmatter: MarkdownConfig = {
  defineNodes: [{ name: 'Frontmatter', block: true, style: t.meta }],
  parseBlock: [
    {
      name: 'Frontmatter',
      parse(cx: BlockContext, line: Line) {
        if (cx.lineStart !== 0 || line.text !== '---') return false;
        const start = cx.lineStart;
        while (cx.nextLine()) {
          if (line.text === '---') {
            const end = cx.lineStart + line.text.length;
            cx.nextLine();
            cx.addElement(cx.elt('Frontmatter', start, end));
            return true;
          }
        }
        return false; // не закрыт — обычный текст
      },
      before: 'HorizontalRule',
    },
  ],
};

/** `[[Note#H^b|alias]]` и `![[embed]]` — до обычных ссылок и картинок. */
const WikiLink: MarkdownConfig = {
  defineNodes: [{ name: 'WikiLink', style: t.link }, { name: 'WikiMark', style: t.processingInstruction }],
  parseInline: [
    {
      name: 'WikiLink',
      parse(cx: InlineContext, next: number, pos: number) {
        const embed = next === 33 && cx.char(pos + 1) === 91 && cx.char(pos + 2) === 91;
        if (!embed && !(next === 91 && cx.char(pos + 1) === 91)) return -1;
        const open = pos + (embed ? 3 : 2);
        for (let i = open; i < cx.end; i++) {
          const c = cx.char(i);
          if (c === 10 || c === 91) return -1;
          if (c === 93) return cx.char(i + 1) === 93 && i > open ? cx.addElement(cx.elt('WikiLink', pos, i + 2, [cx.elt('WikiMark', pos, open), cx.elt('WikiMark', i, i + 2)])) : -1;
        }
        return -1;
      },
      before: 'Link',
    },
  ],
};

/** `==highlight==` — разделитель как у GFM ~~strike~~. */
const HighlightDelim = { resolve: 'Highlight', mark: 'HighlightMark' };
const Highlight: MarkdownConfig = {
  defineNodes: [{ name: 'Highlight', style: t.special(t.content) }, { name: 'HighlightMark', style: t.processingInstruction }],
  parseInline: [
    {
      name: 'Highlight',
      parse(cx: InlineContext, next: number, pos: number) {
        if (next !== 61 || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61) return -1;
        const before = cx.slice(pos - 1, pos), after = cx.slice(pos + 2, pos + 3);
        const sB = /\s|^$/.test(before), sA = /\s|^$/.test(after), pB = PUNCT.test(before), pA = PUNCT.test(after);
        return cx.addDelimiter(HighlightDelim, pos, pos + 2, !sA && (!pA || sB || pB), !sB && (!pB || sA || pA));
      },
      after: 'Emphasis',
    },
  ],
};

/** Отрезки «как есть»: внутри не ищем разметку. `%%…%%` — комментарий, `$$…$$` и `$…$` — математика (не рендерим). */
function verbatim(name: string, open: string, test: (cx: InlineContext, from: number, to: number) => boolean = () => true) {
  const codes = [...open].map((c) => c.charCodeAt(0));
  return {
    name,
    parse(cx: InlineContext, next: number, pos: number) {
      if (codes.some((c, i) => cx.char(pos + i) !== c) || next !== codes[0]) return -1;
      const from = pos + open.length;
      const close = cx.slice(from, cx.end).indexOf(open);
      if (close < 1) return -1;
      const to = from + close;
      return test(cx, from, to) ? cx.addElement(cx.elt(name, pos, to + open.length)) : -1;
    },
    before: 'Emphasis',
  };
}
const Verbatim: MarkdownConfig = {
  defineNodes: [{ name: 'Comment', style: t.comment }, { name: 'Math', style: t.special(t.string) }],
  parseInline: [
    verbatim('Comment', '%%'),
    verbatim('Math', '$$'),
    // $…$: не пробел у краёв и не цифра сразу после (иначе «$5 and $6» — математика)
    verbatim('Math', '$', (cx, from, to) => !/\s/.test(cx.slice(from, from + 1)) && !/\s/.test(cx.slice(to - 1, to)) && !/\d/.test(cx.slice(to + 1, to + 2))),
  ],
};

/** `#tag/sub` — после пробела или в начале строки, не только цифры. */
const Tag: MarkdownConfig = {
  defineNodes: [{ name: 'Tag', style: t.labelName }],
  parseInline: [
    {
      name: 'Tag',
      parse(cx: InlineContext, next: number, pos: number) {
        if (next !== 35 || (pos > cx.offset && !/\s/.test(cx.slice(pos - 1, pos)))) return -1;
        const m = /^#[\p{L}\p{N}_/-]+/u.exec(cx.slice(pos, cx.end));
        if (!m || /^#[\d/]+$/.test(m[0])) return -1;
        return cx.addElement(cx.elt('Tag', pos, pos + m[0].length));
      },
      before: 'Emphasis',
    },
  ],
};

const MODES: Record<string, StreamParser<unknown>> = {
  js: javascript, javascript, jsx: javascript, ts: typescript, typescript, tsx: typescript, json,
  py: python, python, sh: shell, bash: shell, shell, zsh: shell, console: shell,
  yaml, yml: yaml, css, sql: standardSQL, xml, html,
} as Record<string, StreamParser<unknown>>;
const codeParsers = new Map<string, Language>();
const codeParser = (info: string) => {
  const name = info.trim().split(/\s/)[0]!.toLowerCase();
  const mode = MODES[name];
  if (!mode) return null;
  if (!codeParsers.has(name)) codeParsers.set(name, StreamLanguage.define(mode));
  return codeParsers.get(name)!.parser;
};

export const mdParser = base.configure([
  GFM,
  Frontmatter,
  WikiLink,
  Highlight,
  Verbatim,
  Tag,
  parseCode({ codeParser }),
]);

export const markdownLanguage = new Language(defineLanguageFacet({ commentTokens: { block: { open: '%%', close: '%%' } } }), mdParser, [], 'markdown');

export const highlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: t.keyword, color: 'var(--md-kw)' },
    { tag: [t.string, t.special(t.string)], color: 'var(--md-str)' },
    { tag: [t.number, t.bool, t.atom], color: 'var(--md-num)' },
    { tag: [t.comment, t.meta, t.processingInstruction], color: 'var(--muted)' },
    { tag: [t.definition(t.variableName), t.function(t.variableName), t.propertyName], color: 'var(--md-def)' },
  ]),
);
