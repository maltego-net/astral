// Запись голоса (6.1) без React: микрофон → AudioWorklet → 16 kHz mono Int16 → WAV в памяти. iOS пишет MediaRecorder
// только в mp4, Chrome — в webm; WAV собираем сами, чтобы whisper ел его без ffmpeg. Микрофон отпускается сразу после стопа.

export const MAX_MS = 60_000;
export const WARN_MS = 50_000;
const MIN_MS = 400;
/** RMS ниже этого всю запись — тишина. */
const SILENCE = 0.01;

/** Линейный ресемплинг (48 kHz → 16 kHz): для речи достаточно, частота тона сохраняется. */
export function resample(input: Float32Array, from: number, to = 16_000): Float32Array {
  if (from === to) return input;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const x = i * ratio;
    const j = Math.floor(x);
    const f = x - j;
    out[i] = (input[j] ?? 0) * (1 - f) + (input[j + 1] ?? input[j] ?? 0) * f;
  }
  return out;
}

/** PCM float [-1, 1] → WAV (RIFF, PCM 16-bit, mono). */
export function encodeWav(samples: Float32Array, rate = 16_000): Uint8Array {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i]!)) * 0x7fff, true);
  return new Uint8Array(buf);
}

export const rms = (s: Float32Array) => Math.sqrt(s.reduce((n, x) => n + x * x, 0) / Math.max(1, s.length));

/** Итог записи: WAV или причина, почему отправлять нечего. */
export function finish(chunks: Float32Array[], rate: number, ms: number): { wav: Uint8Array; ms: number } | { empty: string } {
  if (ms < MIN_MS) return { empty: "Didn't catch that" };
  const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) (all.set(c, o), (o += c.length));
  if (rms(all) < SILENCE) return { empty: "Didn't catch that" };
  return { wav: encodeWav(resample(all, rate)), ms };
}

// процессор в Blob: отдаёт блоки по 128 сэмплов в главный поток
const WORKLET = `registerProcessor('kityz-tap', class extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0] && inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true; }
});`;

type AudioSessionNav = Navigator & { audioSession?: { type: string } };

export interface Recording {
  /** Остановить и получить WAV (или причину «пусто»). */
  stop(): Promise<{ wav: Uint8Array; ms: number } | { empty: string }>;
  /** Отменить без отправки. */
  cancel(): void;
}

/** Начать запись. onLevel — уровень 0..1 ~20 раз в секунду; onLimit — автостоп на 60 с. */
export async function startRecording(o: { onLevel?: (level: number, ms: number) => void; onLimit?: () => void }): Promise<Recording> {
  const nav = navigator as AudioSessionNav;
  // iOS (4.4): на время записи — play-and-record, после — обратно ambient
  if (nav.audioSession) nav.audioSession.type = 'play-and-record';
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  const ctx = new AudioContext();
  const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
  await ctx.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);
  const src = ctx.createMediaStreamSource(stream);
  const tap = new AudioWorkletNode(ctx, 'kityz-tap');
  const chunks: Float32Array[] = [];
  const started = performance.now();
  let last = 0;
  tap.port.onmessage = (e: MessageEvent<Float32Array>) => {
    chunks.push(e.data);
    const ms = performance.now() - started;
    if (ms - last > 50) (o.onLevel?.(Math.min(1, rms(e.data) * 8), ms), (last = ms));
    if (ms >= MAX_MS) o.onLimit?.();
  };
  src.connect(tap);
  let closed = false;
  const release = () => {
    if (closed) return;
    closed = true;
    tap.port.onmessage = null;
    stream.getTracks().forEach((t) => t.stop()); // индикатор микрофона гаснет сразу
    void ctx.close();
    if (nav.audioSession) nav.audioSession.type = 'ambient';
    document.removeEventListener('visibilitychange', onHide);
  };
  // ушли в фон или звонок — запись отменяется
  const onHide = () => document.visibilityState === 'hidden' && release();
  document.addEventListener('visibilitychange', onHide);
  return {
    async stop() {
      const ms = performance.now() - started;
      const rate = ctx.sampleRate;
      release();
      return finish(chunks, rate, Math.min(ms, MAX_MS));
    },
    cancel: release,
  };
}
