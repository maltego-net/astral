// npm run notes:fidelity (5.4): точность редактора заметок на корпусе test/fixtures/notes-corpus.
// Путь сохранения тот же, что в приложении: текст редактора (CodeMirror, `\n`) → restoreEol (клиент) → keepFormat (сервер).
// 1) no-op: открыть и сохранить без правок — байт-в-байт; 2) одно слово — меняется одна строка;
// 3) структурные правки (перенос блока, строка → to-do, галочка, свойство) — только затронутые строки.
// Отчёт — docs/qa/5.4-fidelity.md. Любая метрика ниже 100 % — exit 1.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { EditorState } from '@codemirror/state';
import { setProp, readProps, fmRange } from '../packages/core/src/frontmatter.ts';
import { keepFormat } from '../apps/orchestrator/src/vault/store.ts';
import { blockAt, moveBlock, toggleTask, turnInto } from '../apps/web/src/notes/blocks.ts';
import { restoreEol } from '../apps/web/src/notes/merge.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const CORPUS = path.join(ROOT, 'test/fixtures/notes-corpus');
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const decode = (b) => (b.subarray(0, 3).equals(BOM) ? b.subarray(3) : b).toString('utf8');
const norm = (t) => t.replace(/\r\n?/g, '\n');

/** Сохранить текст редактора так, как это делает приложение. */
const save = (buf, edited) => keepFormat(buf, restoreEol(decode(buf), edited));
/** Номера изменённых строк (сравнение сырых строк с окончаниями; разная длина — тоже изменение). */
function changedLines(a, b) {
  const x = a.toString('utf8').split('\n'), y = b.toString('utf8').split('\n');
  const out = [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) out.push(i + 1);
  return out;
}
const apply = (state, spec) => state.update(spec).state.doc.toString();
const bodyStart = (doc) => {
  const r = fmRange(doc.toString());
  return r ? doc.lineAt(Math.min(r.end, doc.length)).number + (r.end >= doc.length ? 1 : 0) : 1;
};

const files = fs.readdirSync(CORPUS).filter((f) => f.endsWith('.md')).sort();
const rows = [];
const m = { noop: [0, 0], word: [0, 0], move: [0, 0], todo: [0, 0], check: [0, 0], prop: [0, 0] };
const fails = [];
const tally = (k, ok, file, why) => {
  m[k][1]++;
  if (ok) m[k][0]++;
  else fails.push(`${k}: ${file}${why ? ` — ${why}` : ''}`);
};

for (const f of files) {
  const buf = fs.readFileSync(path.join(CORPUS, f));
  const text = norm(decode(buf));
  const state = EditorState.create({ doc: text });

  // 1. no-op
  tally('noop', save(buf, state.doc.toString()).equals(buf), f);

  // строки тела (не frontmatter, не код) с подходящим словом
  const from = bodyStart(state.doc);
  let fence = false;
  let wordLine = null;
  for (let i = 1; i <= state.doc.lines; i++) {
    const t = state.doc.line(i).text;
    if (/^\s*(```|~~~)/.test(t)) fence = !fence;
    if (i < from || fence || wordLine) continue;
    const w = /(?<![\p{L}\p{N}_[#^|])[\p{L}]{4,}(?![\p{L}\p{N}_\]])/u.exec(t);
    if (w && !/^\s*\|/.test(t)) wordLine = { line: i, at: state.doc.line(i).from + w.index, len: w[0].length };
  }
  // 2. одно слово
  if (wordLine) {
    const out = save(buf, apply(state, { changes: { from: wordLine.at, to: wordLine.at + wordLine.len, insert: 'WORD' } }));
    const ch = changedLines(buf, out);
    tally('word', ch.length === 1 && ch[0] === wordLine.line, f, `changed lines ${ch.join(',')}`);
  }

  // 3a. перенос первого блока тела за второй
  const blocks = [];
  for (let i = from; i <= state.doc.lines && blocks.length < 2; ) {
    const b = blockAt(state, i);
    if (b.kind !== 'blank') blocks.push(b);
    i = b.last + 1;
  }
  if (blocks.length === 2) {
    const [b1, b2] = blocks;
    const spec = moveBlock(state, b1, b2.last + 1);
    if (spec) {
      const out = save(buf, apply(state, spec));
      const ch = changedLines(buf, out);
      tally('move', ch.every((n) => n >= b1.first && n <= b2.last), f, `changed ${ch.join(',')} outside ${b1.first}-${b2.last}`);
    }
  }
  // 3b. абзац → to-do
  for (let i = from; i <= state.doc.lines; i++) {
    const b = blockAt(state, i);
    if (b.kind !== 'paragraph') {
      i = b.last;
      continue;
    }
    const out = save(buf, apply(state, turnInto(state, { first: i, last: i, kind: 'paragraph' }, 'todo')));
    const ch = changedLines(buf, out);
    tally('todo', ch.length === 1 && ch[0] === i, f, `changed ${ch.join(',')}`);
    break;
  }
  // 3c. галочка
  const task = /^\s*[-*+] \[[ xX]\]/m.exec(text);
  if (task) {
    const pos = task.index + task[0].indexOf('[');
    const out = save(buf, apply(state, toggleTask(state, pos)));
    tally('check', changedLines(buf, out).length === 1, f);
  }
  // 3d. свойство через панель
  if (readProps(text).status === 'ok' && fmRange(text)) {
    const out = save(buf, setProp(text, 'type', 'changed'));
    const ch = changedLines(buf, out);
    const had = readProps(text).props.some((p) => p.key === 'type');
    tally('prop', had ? ch.length === 1 : ch.length === 2 && Math.abs(ch[0] - ch[1]) === 1, f, `changed ${ch.join(',')}`);
  }
  rows.push(f);
}

const pct = ([a, n]) => (n ? `${a}/${n} (${Math.round((a / n) * 1000) / 10} %)` : '—');
// вес чанка редактора — если есть сборка
let chunk = 'run `npm run build:web` first';
const assets = path.join(ROOT, 'apps/web/dist/assets');
if (fs.existsSync(assets)) {
  const js = fs.readdirSync(assets).filter((f) => /^notes-.*\.js$/.test(f));
  if (js.length) chunk = `${(js.reduce((n, f) => n + zlib.gzipSync(fs.readFileSync(path.join(assets, f)), { level: 9 }).length, 0) / 1024).toFixed(1)} KB gzip (${js.join(', ')})`;
}

const report = `# 5.4 — точность редактора заметок

Сгенерировано \`npm run notes:fidelity\` · ${new Date().toISOString().slice(0, 10)} · корпус \`test/fixtures/notes-corpus\`: ${files.length} файлов
(frontmatter с комментариями и разными списками, задачи, вложенные списки \`- * 1. 1)\`, все формы wikilinks и embeds,
callouts со сворачиванием, таблицы, код, \`==highlight==\`, \`%%comment%%\`, \`^block-id\`, теги, сноски, HTML, математика,
жёсткие переносы, CRLF, BOM, смешанные окончания, без финального перевода строки, длинные строки, кириллица и умлауты).

Путь сохранения тот же, что в приложении: текст CodeMirror → \`restoreEol\` (клиент) → \`keepFormat\` (сервер).

| Метрика | A. CodeMirror 6 + live preview | B. Milkdown | C. BlockNote |
|---|---|---|---|
| 1. No-op round-trip, байт-в-байт | **${pct(m.noop)}** | не замерялся | не замерялся |
| 2. Одно слово → одна строка diff | **${pct(m.word)}** | — | — |
| 3a. Перенос блока → только строки двух блоков | **${pct(m.move)}** | — | — |
| 3b. Абзац → to-do → одна строка | **${pct(m.todo)}** | — | — |
| 3c. Галочка в чек-листе → одна строка | **${pct(m.check)}** | — | — |
| 3d. Свойство через панель → одна строка (новый ключ — одна добавленная) | **${pct(m.prop)}** | — | — |
| 4. Чанк редактора | ${chunk} | — | — |

${fails.length ? `**Провалы:**\n\n${fails.map((x) => `- ${x}`).join('\n')}\n` : 'Провалов нет.'}

## Почему B и C не доводились

Правило ТЗ: кандидат с потерями в метрике 1 отпадает. A по построению хранит исходный текст — сериализации нет, и метрика 1
у него 100 %. B и C хранят документ как дерево (ProseMirror / блоки) и пишут markdown заново через remark-сериализатор:
маркеры списков \`*\`/\`+\`/\`1)\` нормализуются, лишнее экранируется (\`_\`, \`*\`, \`[\`), таблицы выравниваются, \`%%…%%\`,
\`^block-id\`, \`==…==\` и callouts без плагинов теряются или экранируются, CRLF и BOM не сохраняются. На этом корпусе это
провал метрики 1 уже на первых файлах, поэтому спайк по ним не делался (ТЗ: «если выбран A — B и C можно не доводить»).

## Ручная проверка на iPhone

WebKit в Playwright на этом Windows не запускается (см. playwright.config.ts) — экран Notes снят эмуляцией iPhone
в Chromium (\`npm run test:ui\`). Ввод, выделение и клавиатура на настоящем iPhone — по списку \`docs/qa/4.7-iphone.md\`
плюс: \`/\` → To-do, \`[[\` → автодополнение, панель над клавиатурой, галочка, свойство, Today's note.
`;
fs.mkdirSync(path.join(ROOT, 'docs/qa'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'docs/qa/5.4-fidelity.md'), report);
console.table(Object.fromEntries(Object.entries(m).map(([k, v]) => [k, pct(v)])));
if (fails.length) {
  console.error(fails.join('\n'));
  process.exit(1);
}
console.log(`ok — ${files.length} files, report: docs/qa/5.4-fidelity.md`);
