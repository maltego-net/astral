// Learn: разбор Cards.md, FSRS двигает срок, пропавшая строка выходит из сессии, плохая карточка — задача Tutor.
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.ts';
import { learnService, parseCards } from '../src/learn.ts';

describe('learn', () => {
  it('разбор: одна сторона, две стороны, пропуск; заметки и код — не карточки', () => {
    const cards = parseCards(
      ['# Deutsch', '', '- Ich habe keine Zeit. :: У меня нет времени. ^c-7f3a9b', 'опоздать на поезд ::: den Zug verpassen ^c-91b2e0', 'Ich habe ==keine Zeit== gehabt. ^c-0c4d11', 'просто заметка', '```', 'a :: b', '```', 'без id :: no id'].join('\n'),
      'Deutsch',
    );
    expect(cards.map((c) => [c.id, c.kind, c.front, c.back])).toEqual([
      ['c-7f3a9b', 'basic', 'Ich habe keine Zeit.', 'У меня нет времени.'],
      ['c-91b2e0', 'basic', 'опоздать на поезд', 'den Zug verpassen'],
      ['c-91b2e0-r', 'basic', 'den Zug verpassen', 'опоздать на поезд'],
      ['c-0c4d11', 'cloze', 'Ich habe [...] gehabt.', 'Ich habe keine Zeit gehabt.'],
      [expect.stringMatching(/^h-/), 'basic', 'без id', 'no id'],
    ]);
  });

  it('сессия: новые → оценка двигает срок; строка удалена из файла — карточки нет; плохая — задача', () => {
    const db = openDb(':memory:');
    db.vault.setNote('Learning/Deutsch/Cards.md', [], '2026-11-16T10:00:00Z');
    let file = 'eins :: один ^c-aaaa01\nzwei :: два ^c-aaaa02\n';
    const fixed: string[] = [];
    let t = new Date('2026-11-16T10:00:00Z');
    const s = learnService({
      db,
      read: (p) => (p.endsWith('Cards.md') ? { content: file, frontmatter: null } : { content: '', frontmatter: { lang: 'de-DE' } }),
      fixCard: (c) => fixed.push(c.id),
      now: () => t,
    });
    const first = s.today();
    expect(first.cards.map((c) => [c.id, c.fresh, c.lang])).toEqual([['c-aaaa01', true, 'de-DE'], ['c-aaaa02', true, 'de-DE']]);
    expect(first.cards[0]!.next).toHaveLength(4);

    const r = s.review('c-aaaa01', 4, 3000);
    expect(new Date(r.due).getTime()).toBeGreaterThan(t.getTime() + 86_400_000); // Easy — через дни
    expect(s.today().cards.map((c) => c.id)).toEqual(['c-aaaa02']);

    t = new Date(t.getTime() + 30 * 86_400_000);
    expect(s.today().cards.map((c) => c.id)).toContain('c-aaaa01'); // пора повторить

    file = 'eins :: один ^c-aaaa01\n';
    expect(s.today().cards.map((c) => c.id)).toEqual(['c-aaaa01']);

    s.bad('c-aaaa01', 'wrong translation');
    expect(fixed).toEqual(['c-aaaa01']);
    expect(s.today().cards).toEqual([]);
    expect(s.recent('Deutsch', 60).added).toBe(1);
  });

  it('сводка недели: первые показы не входят в точность; дважды «Again» — в трудных', () => {
    const db = openDb(':memory:');
    db.vault.setNote('Learning/Deutsch/Cards.md', [], '2026-11-16T10:00:00Z');
    let t = new Date('2026-11-16T10:00:00Z');
    const s = learnService({ db, read: () => ({ content: 'eins :: один ^c-aaaa01\nzwei :: два ^c-aaaa02\n', frontmatter: null }), fixCard: () => {}, now: () => t });
    s.today();
    s.review('c-aaaa01', 3, null); // первый показ
    s.review('c-aaaa02', 1, null);
    t = new Date(t.getTime() + 60_000);
    s.review('c-aaaa02', 1, null);
    s.review('c-aaaa01', 3, null);
    t = new Date(t.getTime() + 86_400_000);
    s.review('c-aaaa02', 3, null);
    const w = s.week('UTC');
    expect(w).toMatchObject({ answers: 5, days: 2, recall: 67, decks: [{ deck: 'Deutsch', fresh: 2, reviews: 3, recall: 67, mature: 0 }] });
    expect(w.hardest).toEqual([{ front: 'zwei', deck: 'Deutsch', n: 2 }]);
  });
});
