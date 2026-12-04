// Экраны на демо-данных (?demo=crew): ничего не вылезает, цели касания ≥ 44 px, поля ≥ 16 px, нет русского в UI,
// нет ошибок в консоли, axe без serious/critical; скриншоты-baseline после того, как сущности нарисованы.
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import fs from 'node:fs';

const SCREENS: [name: string, hash: string][] = [
  ['home', '#/home'],
  ['crew', '#/team'],
  ['profile', '#/chat/dev'],
  ['board', '#/board'],
  ['inbox', '#/approvals'],
  ['life', '#/reminders'],
  ['calendar', '#/calendar/day'],
  ['week', '#/calendar/week'],
  ['brief', '#/brief'],
  ['notes', '#/notes'],
  ['note', `#/notes/${encodeURIComponent('Career/Projects/Kityz roadmap.md')}`],
  ['system', '#/system'],
];
const phone = (p: Page) => (p.viewportSize()?.width ?? 1280) < 600;
// эталоны — в docs/screenshots: в публичный репо не попадают (и шрифты другой ОС дали бы другой кадр) — нет эталона, нет сравнения
const hasBaseline = (name: string) => fs.existsSync(test.info().snapshotPath(name));
const shot = async (page: Page, name: string) => hasBaseline(name) && (await expect(page).toHaveScreenshot(name));

async function open(page: Page, hash: string, scene = 'crew') {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/?demo=${scene}${hash}`);
  await page.waitForSelector('.app');
  // появление экрана (конечные CSS-анимации) должно закончиться: axe не должен мерить полупрозрачный текст
  await page.waitForFunction(() => document.getAnimations().every((a) => a.effect?.getTiming().iterations === Infinity || a.playState !== 'running'));
  return errors;
}

for (const [name, hash] of SCREENS)
  test(`${name}: раскладка, касания, тексты, доступность`, async ({ page }) => {
    const errors = await open(page, hash);
    const m = await page.evaluate(() => {
      const html = document.documentElement;
      const small: string[] = [];
      for (const el of document.querySelectorAll<HTMLElement>('button, input:not([type=checkbox]):not([type=range]), select, textarea, [role=button]')) {
        const r = el.getBoundingClientRect();
        if (!r.width || el.closest('[hidden], .sr-only') || el.classList.contains('link')) continue; // текстовые ссылки внутри строки — исключение WCAG 2.5.8
        if (el.closest('.cal-col')) continue; // блоки шкалы календаря: высота = длительность (исключение WCAG 2.5.8 «essential»)
        if (r.height < 44 || r.width < 44) small.push(`${el.tagName.toLowerCase()}.${el.className} "${(el.textContent ?? '').trim().slice(0, 24)}" ${Math.round(r.width)}×${Math.round(r.height)}`);
      }
      const tinyFont = [...document.querySelectorAll<HTMLElement>('input, select, textarea')].filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => el.outerHTML.slice(0, 60));
      return { scroll: html.scrollWidth - innerWidth, small, tinyFont, cyrillic: (document.body.innerText.match(/[А-Яа-яЁё]+/g) ?? []).slice(0, 5), junk: /undefined|NaN|\[object Object\]/.test(document.body.innerText) };
    });
    expect(m.scroll, 'horizontal scroll').toBeLessThanOrEqual(0);
    expect(m.cyrillic, 'Russian text in the UI').toEqual([]);
    expect(m.junk, 'undefined / NaN / [object Object] in the UI').toBe(false);
    if (phone(page)) {
      expect(m.small, 'touch targets under 44×44').toEqual([]);
      expect(m.tinyFont, 'inputs under 16px (iOS zooms)').toEqual([]);
    }
    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
    expect(errors).toEqual([]);
  });

for (const [name, hash] of SCREENS.filter(([n]) => ['crew', 'board', 'inbox', 'profile', 'system', 'life', 'calendar', 'week', 'brief', 'notes', 'note'].includes(n)))
  test(`${name}: скриншот`, async ({ page }) => {
    // эталоны — в docs/screenshots, в публичный репо не попадают (и шрифты другой ОС дали бы другой кадр)
    test.skip(!hasBaseline(`${name}.png`), 'no baseline screenshot');
    await open(page, hash);
    await expect(page).toHaveScreenshot(`${name}.png`);
  });

// Notes (5.4): свойства, слэш-меню, [[автодополнение]], панель над клавиатурой (касание) — и поле ввода ей не закрыто
test('note: свойства, слэш-меню, [[ и панель над клавиатурой', async ({ page }) => {
  const errors = await open(page, `#/notes/${encodeURIComponent('Career/Projects/Kityz roadmap.md')}`);
  await expect(page.locator('.props .prop-key', { hasText: 'type' })).toBeVisible();
  await expect(page.locator('.cm-callout-head')).toBeVisible();
  await expect(page.locator('.cm-table table')).toBeVisible();
  await expect(page.locator('.cm-content .cm-wiki-missing', { hasText: 'Ideas not written yet' })).toBeVisible();
  // frontmatter спрятан в редакторе — его показывает панель свойств
  await expect(page.locator('.cm-content')).not.toContainText('side/project');
  const last = page.locator('.cm-line').last();
  await last.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/to');
  await expect(page.locator('.cm-tooltip-autocomplete')).toContainText('To-do');
  await shot(page, 'note-slash.png');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Buy milk [[Wee');
  await expect(page.locator('.cm-tooltip-autocomplete')).toContainText('Weekly plan');
  await page.keyboard.press('Enter');
  // живой предпросмотр прячет [[ ]]: ссылка видна виджетом
  await expect(page.locator('.cm-content .cm-wiki', { hasText: 'Weekly plan' })).toBeVisible();
  if (phone(page)) {
    const bar = page.locator('.key-bar');
    await expect(bar).toBeVisible();
    const m = await page.evaluate(() => {
      const caret = getSelection()!.getRangeAt(0).getBoundingClientRect();
      const bar = document.querySelector('.key-bar')!.getBoundingClientRect();
      const small = [...document.querySelectorAll<HTMLElement>('.key-bar button')].filter((b) => b.getBoundingClientRect().height < 44 || b.getBoundingClientRect().width < 44).length;
      return { covered: caret.bottom > bar.top, small, scroll: document.documentElement.scrollWidth - innerWidth };
    });
    expect(m.covered, 'the typing line is under the keyboard bar').toBe(false);
    expect(m.small, 'keyboard bar buttons under 44×44').toBe(0);
    expect(m.scroll, 'horizontal scroll').toBeLessThanOrEqual(0);
    await shot(page, 'note-keybar.png');
  }
  expect(errors).toEqual([]);
});
