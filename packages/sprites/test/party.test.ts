// Праздники и пасхалки на клиенте (шаг 4.5): очередь в машине состояний, reduced motion, пропущенные, тапы, коробка, оверлеи.
import { describe, expect, it } from 'vitest';
import { awayLine, boxUntil, clockLeft, createCat, frameAt, manifest, overlayFor, PARTY_WAIT_MS, pokeStep, reduce, splitMissed, STILL_MS, type CatState, type Input } from '../src/index.ts';

const T0 = 1_000_000;
const run = (inputs: [number, Input][], cat = createCat('dev', T0)) => inputs.reduce<CatState>((s, [t, i]) => reduce(s, i, T0 + t, manifest), cat);
const party: Input = { t: 'celebrate', clip: 'special', cat: 'kevin' };

describe('праздник в машине состояний', () => {
  it('свободный кот празднует сразу ролевой анимацией', () => {
    const s = run([[0, party]]);
    expect(frameAt(s, T0 + 10, manifest).clip).toBe('special');
  });

  it('занятый кот ждёт done, потом праздник идёт следом за «готово»', () => {
    let s = run([[0, { t: 'status', status: 'working' }], [10, { t: 'event', e: { type: 'editing', path: 'a.ts' } }], [1_000, party]]);
    expect(frameAt(s, T0 + 1_100, manifest).clip).not.toBe('special');
    s = reduce(s, { t: 'event', e: { type: 'done', summary: 'ok' } }, T0 + 2_000, manifest);
    expect(frameAt(s, T0 + 2_010, manifest).clip).toBe('done');
    const doneMs = (manifest.clips.done!.frames / manifest.clips.done!.fps!) * 1000;
    expect(frameAt(s, T0 + 2_000 + doneMs + 50, manifest).clip).toBe('special');
  });

  it('ждёт не дольше 2 часов', () => {
    const s = run([[0, { t: 'status', status: 'working' }], [10, party], [PARTY_WAIT_MS + 1_000, { t: 'status', status: 'idle' }]]);
    expect(s.party).toBeNull();
    expect(frameAt(s, T0 + PARTY_WAIT_MS + 1_010, manifest).clip).not.toBe('special');
  });

  it('ждущий меня кот важнее праздника', () => {
    const s = run([[0, party], [10, { t: 'event', e: { type: 'waiting_for_user', question: '?' } }]]);
    expect(frameAt(s, T0 + 2_000, manifest).clip).toBe('wait');
  });

  it('reduced motion: статичный кадр 2 секунды', () => {
    const s = run([[0, { t: 'reducedMotion', on: true }], [10, party]]);
    const a = frameAt(s, T0 + 20, manifest);
    const b = frameAt(s, T0 + 1_500, manifest);
    expect(a).toMatchObject({ clip: 'special', frame: b.frame });
    expect(frameAt(s, T0 + 10 + STILL_MS + 10, manifest).clip).not.toBe('special');
  });

  it('зумис: бег туда-обратно, кот смотрит, куда бежит', () => {
    const s = run([[0, { t: 'celebrate', clip: 'zoomies', cat: 'kevin' }]]);
    const f1 = frameAt(s, T0 + 100, manifest);
    const f2 = frameAt(s, T0 + 500, manifest);
    expect(f1.clip).toBe('run');
    expect(f1.dx).toBeGreaterThan(0);
    expect(f2.flip).toBe(true);
  });
});

describe('пропущенные праздники', () => {
  const c = (id: string, reasons = ['Long haul: 40 min'], kind: 'prey' | 'role' | 'zoomies' = 'prey', agentId = 'dev') => ({ id, agentId, taskId: `t${id}`, kind, reasons, createdAt: '' });

  it('не больше 2 анимаций, остальное — строкой', () => {
    const { play, rest } = splitMissed([c('5'), c('4'), c('3', ['Epic done'], 'role', 'lead'), c('2'), c('1', ['3am zoomies'], 'zoomies')]);
    expect(play.map((x) => x.id)).toEqual(['4', '5']); // по порядку событий
    expect(awayLine(rest, (a) => ({ lead: 'Felix' })[a] ?? a)).toBe('While you were away: 2 strong tasks. Felix finished an epic. 1 night zoomies.');
  });
});

describe('пасхалки', () => {
  it('«не тыкай»: тап — мррр, 5 тапов за 2 с — распушился и 10 с не реагирует', () => {
    let p = { taps: [] as number[], sulkUntil: 0 };
    const tap = (t: number) => {
      const r = pokeStep(p, t);
      p = r.p;
      return r.react;
    };
    expect(tap(0)).toBe('mrrr');
    expect([tap(300), tap(600), tap(900)]).toEqual(['mrrr', 'mrrr', 'mrrr']);
    expect(tap(1_200)).toBe('huff');
    expect(tap(5_000)).toBeNull();
    expect(tap(11_300)).toBe('mrrr');
    // медленные тапы не злят
    p = { taps: [], sulkUntil: 0 };
    expect([0, 1_000, 2_100, 3_200, 4_300].map(tap)).not.toContain('huff');
  });

  it('коробка — только когда все движки на лимите; отсчёт до ближайшего сброса', () => {
    expect(boxUntil([{ state: 'exhausted', resetAt: '2026-10-02T14:00:00Z' }, { state: 'ok', resetAt: null }])).toBeNull();
    expect(boxUntil([{ state: 'exhausted', resetAt: '2026-10-02T16:00:00Z' }, { state: 'exhausted', resetAt: '2026-10-02T14:00:00Z' }])).toBe('2026-10-02T14:00:00Z');
    expect(clockLeft('2026-10-02T14:00:00Z', Date.parse('2026-10-02T11:46:00Z'))).toBe('2:14');
  });

  it('оверлеи: «!» у ждущего, «zzz» у спящего и офлайн', () => {
    expect(overlayFor('wait', false, 0)?.prop).toBe('exclaim');
    expect(overlayFor('sleep', true, 0)?.prop).toBe('zzz');
    expect(overlayFor('lie', true, 0)?.prop).toBe('zzz'); // офлайн
    expect(overlayFor('lie', false, 0)).toBeNull(); // долгий idle
    expect(overlayFor('error', false, 0)).toBeNull();
  });
});
