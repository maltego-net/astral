// Звуки Astral: синтез на Web Audio, без файлов. Короткие «вычислительные» сигналы — синус, квадрат, шум через фильтры.
// API как у прежнего синтеза котов: play(ctx, id, { gain, destination }) → Voice | void.

type Opts = { gain: number; destination: AudioNode };

/** Огибающая: быстрая атака, экспоненциальный спад; start — смещение от «сейчас» в секундах. */
function env(ctx: BaseAudioContext, o: Opts, peak: number, start: number, attack: number, dur: number): GainNode {
  const g = ctx.createGain();
  const t = ctx.currentTime + start;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak * o.gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  g.connect(o.destination);
  return g;
}
function tone(ctx: BaseAudioContext, type: OscillatorType, from: number, to: number, out: AudioNode, start: number, dur: number) {
  const s = ctx.createOscillator();
  const t = ctx.currentTime + start;
  s.type = type;
  s.frequency.setValueAtTime(from, t);
  if (to !== from) s.frequency.exponentialRampToValueAtTime(to, t + dur);
  s.connect(out);
  s.start(t);
  s.stop(t + dur + 0.02);
}
function noise(ctx: BaseAudioContext, out: AudioNode, start: number, dur: number) {
  const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
  const s = ctx.createBufferSource();
  s.buffer = buf;
  s.connect(out);
  s.start(ctx.currentTime + start);
}
function filter(ctx: BaseAudioContext, type: BiquadFilterType, freq: number, out: AudioNode, q = 1) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  f.connect(out);
  return f;
}

export function play(ctx: BaseAudioContext, id: string, o: Opts): { stop(): void } | void {
  switch (id) {
    case 'signal': {
      // ждёт тебя: два мягких пинга квинтой — единственный звук, который зовёт
      tone(ctx, 'sine', 880, 880, env(ctx, o, 0.42, 0, 0.008, 0.38), 0, 0.38);
      tone(ctx, 'sine', 1318.5, 1318.5, env(ctx, o, 0.36, 0.15, 0.008, 0.55), 0.15, 0.55);
      tone(ctx, 'sine', 2637, 2637, env(ctx, o, 0.05, 0.15, 0.004, 0.2), 0.15, 0.2);
      return;
    }
    case 'resolve': {
      // готово: три коротких восходящих блипа, квадрат через мягкий фильтр
      [784, 987.8, 1318.5].forEach((f, i) => tone(ctx, 'square', f, f, filter(ctx, 'lowpass', 2600, env(ctx, o, 0.16, i * 0.065, 0.004, i * 0.065 + 0.09)), i * 0.065, 0.09));
      return;
    }
    case 'fault': {
      // ошибка: два расстроенных пилообразных тона падают вниз + сухой треск
      const g = env(ctx, o, 0.22, 0, 0.004, 0.24);
      const band = filter(ctx, 'bandpass', 900, g, 1.2);
      tone(ctx, 'sawtooth', 240, 110, band, 0, 0.22);
      tone(ctx, 'sawtooth', 247, 113, band, 0, 0.22);
      noise(ctx, filter(ctx, 'highpass', 3000, env(ctx, o, 0.12, 0, 0.002, 0.04)), 0, 0.04);
      return;
    }
    case 'shift': {
      // смена движка: шум проходит полосой снизу вверх и щёлкает в конце
      const g = env(ctx, o, 0.2, 0, 0.03, 0.3);
      const sweep = filter(ctx, 'bandpass', 400, g, 4);
      const t = ctx.currentTime;
      sweep.frequency.setValueAtTime(400, t);
      sweep.frequency.exponentialRampToValueAtTime(3600, t + 0.26);
      noise(ctx, sweep, 0, 0.3);
      tone(ctx, 'sine', 2093, 2093, env(ctx, o, 0.08, 0.27, 0.003, 0.33), 0.27, 0.06);
      return;
    }
    case 'boot': {
      // агент начал: тонкий чирп вверх
      tone(ctx, 'sine', 2200, 3300, env(ctx, o, 0.07, 0, 0.004, 0.07), 0, 0.07);
      return;
    }
    case 'idle': {
      // лимит: тон медленно опускается и гаснет
      tone(ctx, 'sine', 392, 247, env(ctx, o, 0.14, 0, 0.02, 0.5), 0, 0.5);
      return;
    }
    case 'click': {
      // клик интерфейса: сухой механический тик
      noise(ctx, filter(ctx, 'highpass', 2500, env(ctx, o, 0.22, 0, 0.001, 0.018)), 0, 0.02);
      tone(ctx, 'square', 1600, 1600, filter(ctx, 'lowpass', 3000, env(ctx, o, 0.04, 0, 0.001, 0.012)), 0, 0.012);
      return;
    }
    case 'tick': {
      // расшифровка текста: едва слышный тик со случайной высотой
      noise(ctx, filter(ctx, 'bandpass', 3000 + Math.random() * 3000, env(ctx, o, 0.08, 0, 0.001, 0.01), 3), 0, 0.012);
      return;
    }
  }
}
