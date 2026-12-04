// Заглушка синтеза (шаг 4.4) — тот же API, что у sounds/sounds.ts от чата про котов: play(ctx, id, { gain, destination }).
// Простые узнаваемые чипы на осцилляторах и шуме. Когда появится sounds.ts, веб возьмёт его, а этот файл останется запасным.

type Opts = { gain: number; destination: AudioNode };

function env(ctx: BaseAudioContext, o: Opts, peak: number, attack: number, dur: number): GainNode {
  const g = ctx.createGain();
  const t = ctx.currentTime;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak * o.gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  g.connect(o.destination);
  return g;
}
function osc(ctx: BaseAudioContext, type: OscillatorType, freqs: [number, number][], to: AudioNode, dur: number) {
  const s = ctx.createOscillator();
  s.type = type;
  const t = ctx.currentTime;
  s.frequency.setValueAtTime(freqs[0]![1], t);
  for (const [at, f] of freqs.slice(1)) s.frequency.exponentialRampToValueAtTime(f, t + at);
  s.connect(to);
  s.start(t);
  s.stop(t + dur);
  return s;
}
function noise(ctx: BaseAudioContext, dur: number, loop = false) {
  const len = Math.floor(ctx.sampleRate * dur);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
  const s = ctx.createBufferSource();
  s.buffer = buf;
  s.loop = loop;
  return s;
}
function filter(ctx: BaseAudioContext, type: BiquadFilterType, freq: number, to: AudioNode, q = 1) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  f.connect(to);
  return f;
}

export function play(ctx: BaseAudioContext, id: string, o: Opts): { stop(): void } | void {
  const t = ctx.currentTime;
  switch (id) {
    case 'meow': {
      // «ми-яу»: глиссандо вверх и вниз через «гласный» фильтр
      const g = env(ctx, o, 0.5, 0.04, 0.45);
      osc(ctx, 'sawtooth', [[0, 520], [0.12, 880], [0.42, 560]], filter(ctx, 'bandpass', 1400, g, 2), 0.45);
      return;
    }
    case 'mrrr': {
      // короткая трель: низкий тон с быстрой модуляцией громкости
      const g = env(ctx, o, 0.45, 0.03, 0.4);
      const trem = ctx.createGain();
      trem.connect(g);
      const lfo = ctx.createOscillator();
      const depth = ctx.createGain();
      lfo.frequency.value = 28;
      depth.gain.value = 0.5;
      lfo.connect(depth).connect(trem.gain);
      lfo.start(t);
      lfo.stop(t + 0.4);
      osc(ctx, 'triangle', [[0, 200], [0.35, 260]], trem, 0.4);
      return;
    }
    case 'purr': {
      // петля до stop(): шум через низкий фильтр, «дыхание» ~25 Гц
      const g = ctx.createGain();
      g.gain.value = 0.6 * o.gain;
      g.connect(o.destination);
      const am = ctx.createGain();
      am.connect(g);
      const lfo = ctx.createOscillator();
      const depth = ctx.createGain();
      lfo.frequency.value = 25;
      depth.gain.value = 0.5;
      lfo.connect(depth).connect(am.gain);
      const src = noise(ctx, 1, true);
      src.connect(filter(ctx, 'lowpass', 180, am));
      lfo.start(t);
      src.start(t);
      return {
        stop() {
          src.stop();
          lfo.stop();
        },
      };
    }
    case 'hiss': {
      const src = noise(ctx, 0.6);
      src.connect(filter(ctx, 'highpass', 3_000, env(ctx, o, 0.35, 0.05, 0.6)));
      src.start(t);
      return;
    }
    case 'mug_break': {
      // «дзынь»: щелчок шума и несколько звонких осколков
      const src = noise(ctx, 0.12);
      src.connect(filter(ctx, 'bandpass', 4_000, env(ctx, o, 0.5, 0.002, 0.12), 0.8));
      src.start(t);
      for (const [f, d] of [[2_480, 0.5], [3_390, 0.35], [5_120, 0.25]] as const) osc(ctx, 'sine', [[0, f]], env(ctx, o, 0.18, 0.002, d), d);
      return;
    }
    case 'whoosh': {
      // «вжух»: шум, фильтр уезжает вверх
      const src = noise(ctx, 0.45);
      const f = filter(ctx, 'bandpass', 300, env(ctx, o, 0.5, 0.15, 0.45), 1.5);
      f.frequency.exponentialRampToValueAtTime(3_000, t + 0.4);
      src.connect(f);
      src.start(t);
      return;
    }
    case 'click':
      osc(ctx, 'square', [[0, 1_800]], env(ctx, o, 0.12, 0.001, 0.02), 0.02);
      return;
  }
}
