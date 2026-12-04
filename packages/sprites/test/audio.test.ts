// Звуки (шаг 4.4): разблокировка на моке AudioContext, правила, лимит частоты, тихие часы, кадры → звуки.
import { describe, expect, it, vi } from 'vitest';
import { allowed, createAudio, createCat, createLimiter, frameAt, inQuietHours, loopSound, manifest, reduce, step, type Ctx, type Gate, type Seen } from '../src/index.ts';

function mockCtx() {
  const param = () => ({ value: 1, setTargetAtTime: vi.fn() });
  const node = () => ({ connect: vi.fn((n: unknown) => n) });
  const gains: { gain: ReturnType<typeof param> }[] = [];
  const c = {
    state: 'suspended',
    currentTime: 0,
    destination: node(),
    onstatechange: null as ((ev: never) => unknown) | null,
    resume: vi.fn(async () => {
      c.state = 'running';
      c.onstatechange?.(undefined as never);
    }),
    createGain: () => {
      const g = { ...node(), gain: param() };
      gains.push(g);
      return g;
    },
    createDynamicsCompressor: node,
    createBuffer: vi.fn(() => ({})),
    createBufferSource: () => ({ ...node(), buffer: null as unknown, start: vi.fn() }),
  };
  return { c: c as typeof c & Ctx, gains };
}
function setup(nav?: { audioSession?: { type: string } }) {
  const { c, gains } = mockCtx();
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const stop = vi.fn();
  const synth = vi.fn(() => ({ stop }));
  const audio = createAudio({ create: () => c, synth, win, doc, ...(nav && { nav }) });
  return { c, gains, win, doc, synth, stop, audio };
}

describe('аудио: разблокировка', () => {
  it('suspended → жест → resume; до этого звуки отбрасываются без очереди', async () => {
    const { c, win, synth, audio } = setup();
    expect(audio.play('meow', 'cats')).toBeNull();
    win.dispatchEvent(new Event('pointerdown'));
    await vi.waitFor(() => expect(c.resume).toHaveBeenCalled());
    expect(c.createBuffer).toHaveBeenCalledWith(1, 1, 22_050); // беззвучный буфер в 1 сэмпл
    expect(synth).not.toHaveBeenCalled(); // отброшенный звук не проигрывается позже
    expect(audio.play('meow', 'cats')).not.toBeNull();
    expect(audio.state()).toBe('ready');
  });

  it('interrupted → вкладка снова видна → resume', async () => {
    const { c, win, doc, audio } = setup();
    win.dispatchEvent(new Event('pointerdown'));
    await vi.waitFor(() => expect(audio.state()).toBe('ready'));
    c.state = 'interrupted';
    c.onstatechange?.(undefined as never);
    expect(audio.play('meow', 'cats')).toBeNull();
    c.resume.mockClear();
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(c.resume).toHaveBeenCalledOnce();
  });

  it('audioSession — ambient, если API есть', () => {
    const nav = { audioSession: { type: 'auto' } };
    setup(nav);
    expect(nav.audioSession.type).toBe('ambient');
  });

  it('мурчание: петля входит и уходит fade, без щелчка', async () => {
    const { win, gains, stop, audio } = setup();
    win.dispatchEvent(new Event('pointerdown'));
    await vi.waitFor(() => expect(audio.state()).toBe('ready'));
    vi.useFakeTimers();
    const v = audio.loop('purr', 'cats', 0.3)!;
    const g = gains.at(-1)!;
    expect(g.gain.setTargetAtTime).toHaveBeenLastCalledWith(0.3, 0, expect.any(Number));
    v.stop();
    expect(g.gain.setTargetAtTime).toHaveBeenLastCalledWith(0, 0, expect.any(Number));
    expect(stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(600);
    expect(stop).toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('аудио: правила', () => {
  const g = (p: Partial<Gate> = {}): Gate => ({ enabled: true, categories: { cats: true, ui: false, typing: false }, tabVisible: true, quiet: false, catVisible: () => true, ...p });
  const r = (id: string, category: 'cats' | 'ui' | 'typing' = 'cats') => ({ cat: 'kevin', id, category });

  it('фоновая вкладка, тихие часы, выключенный звук и категории — тишина', () => {
    expect(allowed(r('mrrr'), g())).toBe(true);
    expect(allowed(r('mrrr'), g({ tabVisible: false }))).toBe(false);
    expect(allowed(r('mrrr'), g({ quiet: true }))).toBe(false);
    expect(allowed(r('mrrr'), g({ enabled: false }))).toBe(false);
    expect(allowed(r('click', 'typing'), g())).toBe(false);
    expect(allowed(r('click', 'ui'), g())).toBe(false);
  });

  it('невидимый кот молчит, а мяу ждущего кота играет', () => {
    expect(allowed(r('mug_break'), g({ catVisible: () => false }))).toBe(false);
    expect(allowed(r('meow'), g({ catVisible: () => false }))).toBe(true);
  });

  it('тихие часы через полночь и в чужом часовом поясе', () => {
    const at = (iso: string) => Date.parse(iso);
    expect(inQuietHours(at('2026-10-02T21:30:00Z'), '23:00-08:00', 'Europe/Berlin')).toBe(true); // 23:30 в Берлине
    expect(inQuietHours(at('2026-10-02T05:59:00Z'), '23:00-08:00', 'Europe/Berlin')).toBe(true); // 07:59
    expect(inQuietHours(at('2026-10-02T06:00:00Z'), '23:00-08:00', 'Europe/Berlin')).toBe(false); // 08:00
    expect(inQuietHours(at('2026-10-02T21:30:00Z'), '23:00-08:00', 'UTC')).toBe(false); // 21:30 UTC
    expect(inQuietHours(at('2026-10-02T13:00:00Z'), '12:00-14:00', 'UTC')).toBe(true); // без полуночи
    expect(inQuietHours(at('2026-10-02T13:00:00Z'), null, 'UTC')).toBe(false);
  });
});

describe('аудио: лимит частоты', () => {
  const r = (id: string, cat = 'kevin') => ({ cat, id, category: 'cats' as const });

  it('не чаще раза в 700 мс всего и раза в 10 с на звук кота', () => {
    const l = createLimiter();
    expect(l.pick([r('mrrr')], 0)).toEqual(r('mrrr'));
    expect(l.pick([r('whoosh', 'dave')], 500)).toBeNull();
    expect(l.pick([r('whoosh', 'dave')], 700)).toEqual(r('whoosh', 'dave'));
    expect(l.pick([r('mrrr')], 5_000)).toBeNull(); // тот же звук того же кота
    expect(l.pick([r('mrrr', 'dave')], 5_000)).toEqual(r('mrrr', 'dave'));
    expect(l.pick([r('mrrr')], 10_000)).toEqual(r('mrrr'));
  });

  it('из кандидатов одного окна играет самый важный', () => {
    const l = createLimiter();
    expect(l.pick([r('mrrr', 'a'), r('meow', 'b'), r('whoosh', 'c'), r('mug_break', 'd')], 0)?.id).toBe('meow');
  });
});

describe('аудио: кадры → звуки', () => {
  const play = (prev: Seen | null, clip: string, frame: number) => step(prev, { clip, frame, flip: false, collar: null, dx: 0, hidden: false, muted: false }, manifest, 'kevin');

  it('once — только при входе в клип, не на каждом круге', () => {
    let s = play(null, 'wait', 0);
    expect(s.play.map((x) => x.id)).toEqual(['meow']);
    const frames = manifest.clips.wait!.frames;
    for (let f = 1; f < frames; f++) expect((s = play(s.seen, 'wait', f)).play).toEqual([]);
    expect(play(s.seen, 'wait', 0).play).toEqual([]); // второй круг
    expect(play(play(s.seen, 'sit', 0).seen, 'wait', 0).play.map((x) => x.id)).toEqual(['meow']); // вышел и вошёл снова
  });

  it('звук кадра не теряется, если кадры проскочили', () => {
    const at = manifest.clips.error!.sounds![0]!.frame;
    const s = play(null, 'error', 0);
    expect(s.play).toEqual([]);
    expect(play(s.seen, 'error', at + 1).play.map((x) => x.id)).toEqual(['mug_break']);
  });

  it('мурчание — петля сна, не разовый звук; при выходе из сна петли нет', () => {
    const now = 1_000_000;
    const cat = reduce(createCat('kevin', now), { t: 'status', status: 'sleeping' }, now, manifest);
    const f = frameAt(cat, now + 10, manifest);
    expect(loopSound(manifest, f, 'kevin')?.id).toBe('purr');
    expect(play(null, f.clip, f.frame).play).toEqual([]);
    const awake = reduce(cat, { t: 'status', status: 'idle' }, now + 5_000, manifest);
    expect(loopSound(manifest, frameAt(awake, now + 5_000, manifest), 'kevin')).toBeUndefined();
  });
});
