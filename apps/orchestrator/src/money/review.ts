// Черновик «YYYY-MM Finance Review» (5.7): шаблон Finance Monthly + факты из учёта. Мои разделы (Numbers from Excel,
// What went well, One change, Most pointless expense) остаются пустыми; проверяемые пункты System check — с пометкой (HomeCrew).
import { logEur } from '@kityz/core';

export interface MonthFacts {
  ym: string;
  spent: number;
  income: number;
  byCategory: Record<string, number>;
  byTag: Record<string, number>;
  overruns: { week: string; category: string; spent: number; limit: number }[];
  caps: { category: string; spent: number; cap: number; over: boolean }[];
}

/** На случай, если шаблона в vault нет: те же разделы, что в Finance Monthly. */
export const FALLBACK_TEMPLATE = `---
type: review
area: money
created: {{date:YYYY-MM-DD}}
---
# {{date:YYYY-MM}} Finance Review

Previous: [[{{date-1M:YYYY-MM}} Finance Review]]

## Numbers from Excel

## Overruns this month

## What went well

## One change next month

## Most pointless expense

## Spending by tag
- girlfriend:
- friends:
- solo:

## System check
- [ ] Stayed within the weekly limit
- [ ] Restaurants below cap
- [ ] Gifts below cap
- [ ] Split the money on payday
- [ ] Moved the buffer to the Emergency Fund
`;

const de = (d: string) => `${d.slice(8)}.${d.slice(5, 7)}`;

/** Вставить строки сразу после заголовка раздела (по ключевому слову); раздела нет — без изменений. */
function after(lines: string[], heading: RegExp, add: string[]): void {
  const i = lines.findIndex((l) => /^#{2,3}\s/.test(l) && heading.test(l));
  if (i >= 0 && add.length) lines.splice(i + 1, 0, ...add);
}

export function fillReview(rendered: string, f: MonthFacts, label: (id: string) => string, label2tag = ['girlfriend', 'friends', 'solo']): string {
  const eol = rendered.includes('\r\n') ? '\r\n' : '\n';
  const lines = rendered.split(/\r?\n/);
  after(lines, /numbers from excel/i, [`_From HomeCrew (all imported accounts): spent ${logEur(f.spent)}${f.income ? `, income ${logEur(f.income)}` : ''}._`]);
  const over = [
    ...f.overruns.map((o) => `- Week of ${de(o.week)}: ${o.category} ${logEur(o.spent)} / ${logEur(o.limit)} (HomeCrew)`),
    ...f.caps.filter((c) => c.over).map((c) => `- Monthly cap: ${c.category} ${logEur(c.spent)} / ${logEur(c.cap)} (HomeCrew)`),
  ];
  after(lines, /overrun/i, over.length ? over : ['- No overruns in the data (HomeCrew)']);
  // Spending by tag: заполнить существующие строки «- tag:» или добавить
  const tagAt = lines.findIndex((l) => /^#{2,3}\s/.test(l) && /spending by tag/i.test(l));
  if (tagAt >= 0)
    for (const tag of label2tag) {
      const sum = `${logEur(f.byTag[tag] ?? 0)} (HomeCrew)`;
      let end = lines.findIndex((l, i) => i > tagAt && /^#{1,3}\s/.test(l));
      if (end < 0) end = lines.length;
      const at = lines.findIndex((l, i) => i > tagAt && i < end && new RegExp(`^\\s*[-*]\\s*${tag}\\b`, 'i').test(l));
      if (at >= 0) lines[at] = `${lines[at]!.replace(/:?\s*$/, '')}: ${sum}`;
      else lines.splice(tagAt + 1, 0, `- ${tag}: ${sum}`);
    }
  // System check: отмечаем только то, что видно из данных; остальное не трогаем
  const weeklyOk = f.overruns.length === 0;
  const cap = (re: RegExp) => f.caps.find((c) => re.test(c.category));
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*[-*]\s*)\[[ xX]\](.*)$/.exec(lines[i]!);
    if (!m) continue;
    const text = m[2]!;
    let ok: boolean | null = null;
    if (/weekly limit/i.test(text)) ok = weeklyOk;
    else if (/restaurant/i.test(text)) ok = cap(/restaurant/i) ? !cap(/restaurant/i)!.over : null;
    else if (/gift/i.test(text)) ok = cap(/gift/i) ? !cap(/gift/i)!.over : null;
    if (ok !== null) lines[i] = `${m[1]}[${ok ? 'x' : ' '}]${text.replace(/\s*\(HomeCrew\)$/, '')} (HomeCrew)`;
  }
  const top = Object.entries(f.byCategory).slice(0, 5).map(([k, v]) => `${label(k)} ${logEur(v)}`).join(', ');
  while (lines.length && lines.at(-1) === '') lines.pop();
  lines.push('', '%% kityz:bob-notes:start %%', `Top categories: ${top || '—'}.`, '%% kityz:bob-notes:end %%', '');
  return lines.join(eol);
}
