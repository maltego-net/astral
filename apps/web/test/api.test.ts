// Повторное нажатие не должно создавать дубли: одинаковый POST в пути уходит один раз.
import { describe, expect, it } from 'vitest';
import { api, fetchTransport, setTransport } from '../src/api.ts';

describe('api: повторный POST', () => {
  it('пока ответа нет, такой же запрос не уходит; после ответа и с другим телом — уходит', async () => {
    const sent: string[] = [];
    const answers: (() => void)[] = [];
    setTransport({ ...fetchTransport, request: (method, path, body) => new Promise((ok) => (sent.push(`${method} ${path} ${JSON.stringify(body)}`), answers.push(() => ok({ status: 201, data: {} })))) });
    const add = (title: string) => api('/todos', { method: 'POST', body: { title } });
    const all = [add('a'), add('a'), add('a'), add('b')];
    expect(sent).toHaveLength(2);
    // без тела (билеты) — каждый запрос свой
    all.push(api('/ui/ticket', { method: 'POST' }), api('/ui/ticket', { method: 'POST' }));
    expect(sent).toHaveLength(4);
    answers.forEach((f) => f());
    await Promise.all(all);
    const again = add('a');
    expect(sent).toHaveLength(5);
    answers.at(-1)!();
    await again;
    setTransport(fetchTransport);
  });
});
