// Секции задач: перестановка колонок — порядок меняется, цвет едет вместе с секцией, Inbox всегда первый.
import { describe, expect, it } from 'vitest';
import { moveSection } from '../src/today.tsx';

describe('task sections', () => {
  const all = [{ id: 'inbox', name: 'Inbox' }, { id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }];
  const ids = (l: { id: string; color: number }[] | null) => l?.map((x) => `${x.id}${x.color}`).join(' ');

  it('переставляет и сохраняет цвета; на Inbox — в начало', () => {
    expect(ids(moveSection(all, 'a', 'c'))).toBe('b2 c3 a1');
    expect(ids(moveSection(all, 'c', 'a'))).toBe('c3 a1 b2');
    expect(ids(moveSection(all, 'b', 'inbox'))).toBe('b2 a1 c3');
    expect(ids(moveSection(moveSection(all, 'a', 'c')!, 'a', 'b'))).toBe('a1 b2 c3');
  });

  it('нечего менять — null', () => {
    expect(moveSection(all, 'a', 'a')).toBeNull();
    expect(moveSection(all, 'inbox', 'a')).toBeNull();
    expect(moveSection(all, 'a', 'gone')).toBeNull();
  });
});
