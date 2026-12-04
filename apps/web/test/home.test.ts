// Home: раскладка — сохранённый порядок, новые виджеты в конец включёнными, удалённые выпадают.
import { describe, expect, it } from 'vitest';
import { mergeLayout } from '../src/home.tsx';

describe('home layout', () => {
  it('сохранённое + новые в конец; неизвестные выпадают', () => {
    expect(mergeLayout(null, ['a', 'b'])).toEqual([{ id: 'a', on: true }, { id: 'b', on: true }]);
    expect(mergeLayout([{ id: 'b', on: false }, { id: 'gone', on: true }, { id: 'a', on: true }], ['a', 'b', 'c'])).toEqual([
      { id: 'b', on: false },
      { id: 'a', on: true },
      { id: 'c', on: true },
    ]);
  });
});
