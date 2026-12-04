// Аудиодвижок котов (шаг 4.4), без React и без DOM-типов: один AudioContext на приложение, создаётся лениво.
// Цепочка: голос → категория (gain) → master (gain) → компрессор → динамики. Громкость меняется плавно (setTargetAtTime).
// iOS: контекст стартует suspended — разблокировка на первом жесте; audioSession 'ambient' — уважает беззвучный режим
// и не прерывает музыку. Пока контекст не running, звуки молча отбрасываются — никакой очереди.

export type Category = 'cats' | 'ui' | 'typing';
export interface Voice {
  stop(): void;
}
/** Синтез: sounds/sounds.ts от чата про котов или заглушка sounds/placeholder.ts. Голос с loop играет до stop(). */
export type Synth = (ctx: never, id: string, o: { gain: number; destination: never }) => Voice | void;

interface Param {
  value: number;
  setTargetAtTime(v: number, at: number, tc: number): unknown;
}
interface Node {
  connect(n: Node): unknown;
}
interface Gain extends Node {
  gain: Param;
}
/** То, что движку нужно от AudioContext (мок в тестах). */
export interface Ctx {
  state: string;
  currentTime: number;
  destination: Node;
  onstatechange: ((ev: never) => unknown) | null;
  resume(): Promise<void>;
  createGain(): Gain;
  createDynamicsCompressor(): Node;
  createBuffer(channels: number, length: number, rate: number): unknown;
  createBufferSource(): Node & { buffer: unknown; start(): void };
}
interface Target {
  addEventListener(t: string, f: () => void, o?: object): void;
  removeEventListener(t: string, f: () => void, o?: object): void;
}
export interface AudioDeps {
  create: () => Ctx;
  synth: Synth;
  /** window: жесты. */
  win: Target;
  /** document: visibilitychange. */
  doc: Target & { visibilityState: string };
  /** navigator: audioSession (Safari 16.4+). */
  nav?: { audioSession?: { type: string } };
  /** Звук выключен в настройках — жест не создаёт AudioContext (4.7: выключенное ничего не держит). */
  enabled?: () => boolean;
}

/** Постоянная времени плавной громкости: ~300 мс до тишины. */
const TC = 0.1;
const GESTURES = ['pointerdown', 'touchend', 'keydown'] as const;

export function createAudio(d: AudioDeps) {
  if (d.nav?.audioSession) d.nav.audioSession.type = 'ambient';
  let ctx: Ctx | null = null;
  let master: Gain;
  const cats = {} as Record<Category, Gain>;
  const levels = { master: 0.4, cats: 1, ui: 0, typing: 0 };
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((f) => f());

  function ensure(): Ctx {
    if (ctx) return ctx;
    const c = d.create();
    const comp = c.createDynamicsCompressor();
    comp.connect(c.destination);
    master = c.createGain();
    master.gain.value = levels.master;
    master.connect(comp);
    for (const k of ['cats', 'ui', 'typing'] as const) {
      cats[k] = c.createGain();
      cats[k].gain.value = levels[k];
      cats[k].connect(master);
    }
    c.onstatechange = () => {
      if (c.state !== 'running') arm(); // звонок, Siri, сон — снова ждём жеста
      notify();
    };
    ctx = c;
    return c;
  }

  /** Разблокировка: resume + беззвучный буфер в 1 сэмпл (иначе iOS не «отпускает» вывод). */
  async function unlock() {
    const c = ensure();
    if (c.state === 'running') return;
    const src = c.createBufferSource();
    src.buffer = c.createBuffer(1, 1, 22_050);
    src.connect(c.destination);
    src.start();
    await c.resume().catch(() => {});
    notify();
  }
  const onGesture = () => {
    if (d.enabled && !d.enabled()) return; // слушатель остаётся: включат звук — разблокирует следующий тап
    disarm();
    void unlock();
  };
  function arm() {
    for (const t of GESTURES) d.win.addEventListener(t, onGesture, { capture: true });
  }
  function disarm() {
    for (const t of GESTURES) d.win.removeEventListener(t, onGesture, { capture: true });
  }
  arm();
  d.doc.addEventListener('visibilitychange', () => {
    if (d.doc.visibilityState === 'visible' && ctx && ctx.state !== 'running') void ctx.resume().catch(() => {});
  });

  const ramp = (p: Param, v: number) => (ctx ? p.setTargetAtTime(v, ctx.currentTime, TC) : (p.value = v));

  return {
    unlock,
    /** ready — звук пойдёт; locked — нужен тап (или контекста ещё нет). */
    state: (): 'ready' | 'locked' => (ctx?.state === 'running' ? 'ready' : 'locked'),
    subscribe(f: () => void) {
      listeners.add(f);
      return () => void listeners.delete(f);
    },
    /** Проиграть сейчас или никогда. */
    play(id: string, category: Category, gain = 1): Voice | null {
      if (ctx?.state !== 'running') return null;
      return d.synth(ctx as never, id, { gain, destination: cats[category] as never }) || null;
    },
    /** Петля (мурчание): вход и выход — fade ~300 мс. */
    loop(id: string, category: Category, gain: number): Voice | null {
      if (ctx?.state !== 'running') return null;
      const c = ctx;
      const g = c.createGain();
      g.gain.value = 0;
      g.connect(cats[category]);
      g.gain.setTargetAtTime(gain, c.currentTime, TC);
      const v = d.synth(c as never, id, { gain: 1, destination: g as never });
      return {
        stop() {
          g.gain.setTargetAtTime(0, c.currentTime, TC);
          setTimeout(() => v?.stop(), 600);
        },
      };
    },
    setLevel(k: keyof typeof levels, v: number) {
      levels[k] = v;
      if (!ctx) return;
      ramp(k === 'master' ? master.gain : cats[k].gain, v);
    },
  };
}
export type Audio = ReturnType<typeof createAudio>;
