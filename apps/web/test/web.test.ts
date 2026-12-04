import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@kityz/core';
import { EVENT_VERB, agentState, eventText } from '../src/agentState.ts';
import { addEvents, isNearBottom, type FeedItem } from '../src/feed.ts';

describe('agentState: AgentEvent → состояние словами', () => {
  const reset = new Date(2026, 8, 30, 14, 5).toISOString(); // 14:05 по местному времени
  const cases: [AgentEvent, string, string][] = [
    [{ type: 'started' }, 'starting', 'busy'],
    [{ type: 'thinking' }, 'thinking', 'busy'],
    [{ type: 'reading', path: 'README.md' }, 'reading README.md', 'busy'],
    [{ type: 'editing', path: 'src/math.js' }, 'editing src/math.js', 'busy'],
    [{ type: 'running', command: 'npm test' }, 'running npm test', 'busy'],
    [{ type: 'needs_approval', action: 'Bash: git push' }, 'waiting for you: Bash: git push', 'wait'],
    [{ type: 'waiting_for_user', question: 'Which API?' }, 'waiting for you: Which API?', 'wait'],
    [{ type: 'message', text: 'hi' }, 'writing', 'busy'],
    [{ type: 'limit_reached', resetAt: reset }, 'asleep until 14:05', 'sleep'],
    [{ type: 'limit_reached' }, 'asleep: limit', 'sleep'],
    [{ type: 'error', message: 'boom' }, 'error', 'bad'],
    [{ type: 'done', summary: 'ok' }, 'done', 'ok'],
  ];
  it.each(cases)('%j → %s', (e, text, tone) => {
    expect(agentState(e)).toEqual({ text, tone });
    expect(EVENT_VERB[e.type]).toBeTruthy();
    expect(typeof eventText(e)).toBe('string');
  });
  it('без путей и без событий', () => {
    expect(agentState({ type: 'reading' }).text).toBe('reading');
    expect(agentState(null, true)).toEqual({ text: 'starting', tone: 'busy' });
    expect(agentState(null, false)).toEqual({ text: 'free', tone: 'idle' });
  });
});

describe('лента запуска', () => {
  const ev = (seq: number): FeedItem => ({ seq, at: '2026-09-30T12:00:00Z', event: { type: 'thinking' } });
  it('порядок по seq, повторы игнорируются, без изменений — тот же массив', () => {
    const a = addEvents([], [ev(2), ev(0)]);
    expect(a.map((x) => x.seq)).toEqual([0, 2]);
    const b = addEvents(a, [ev(1), ev(2), ev(1)]);
    expect(b.map((x) => x.seq)).toEqual([0, 1, 2]);
    expect(addEvents(b, [ev(0)])).toBe(b);
  });
  it('автопрокрутка: внизу — да, прокрутил вверх — не дёргаем', () => {
    expect(isNearBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 600 })).toBe(true);
    expect(isNearBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 570 })).toBe(true); // запас
    expect(isNearBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 300 })).toBe(false);
  });
});
