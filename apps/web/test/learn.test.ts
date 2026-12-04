// Learn: проверка ответа (опечатка — «почти»), ответ у пропуска — только слова пропуска, подписи интервалов.
import { describe, expect, it } from 'vitest';
import { expected, span, verdict } from '../src/learn.tsx';

describe('learn screen helpers', () => {
  it('ответ: регистр и знаки не важны, одна опечатка — почти, иное — нет', () => {
    expect(verdict('den zug verpassen', 'den Zug verpassen.')).toBe('right');
    expect(verdict('den Zug verpasen', 'den Zug verpassen')).toBe('close');
    expect(verdict('den Bus nehmen', 'den Zug verpassen')).toBe('wrong');
    expect(verdict('', 'x')).toBe('wrong');
  });
  it('пропуск: ждём только слова пропуска', () => {
    expect(expected({ kind: 'cloze', front: 'Ich habe [...] gehabt.', back: 'Ich habe keine Zeit gehabt.' })).toBe('keine Zeit');
    expect(expected({ kind: 'basic', front: 'a', back: 'b' })).toBe('b');
  });
  it('интервалы', () => {
    expect([60_000, 600_000, 3 * 3_600_000, 4 * 86_400_000].map(span)).toEqual(['1m', '10m', '3h', '4d']);
  });
});
