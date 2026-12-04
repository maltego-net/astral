// Кнопка «держи и говори» (6.1): держать — запись, отпустить — распознать; короткий тап — режим «тап» (второй тап — стоп);
// смахнуть вверх или влево — отмена. Результат — только в превью (поле ввода), никакой автоотправки.
import { useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { getToken } from '../api.ts';
import type { Recording } from './recorder.ts';
import { MicIcon } from '../icons.tsx';

export interface VoiceResult {
  text: string;
  engine: 'pc' | 'server';
  route: { target: 'todo' | 'event' | 'money' | 'chat' | 'message'; agent?: string; text: string; note?: string };
}
export const voiceLang = () => {
  try {
    return localStorage.getItem('kityz.voiceLang') ?? 'ru';
  } catch {
    return 'ru';
  }
};
type State = { s: 'idle' } | { s: 'listening'; ms: number; level: number; tap: boolean } | { s: 'transcribing' } | { s: 'error'; text: string };

export function Mic({ onResult, label = 'Hold to talk', lang }: { onResult: (r: VoiceResult) => void; label?: string; /** язык распознавания для этого экрана (ru, de, en); иначе — общий */ lang?: string | undefined }) {
  const [st, setSt] = useState<State>({ s: 'idle' });
  const rec = useRef<Recording | null>(null);
  const down = useRef<{ x: number; y: number; at: number } | null>(null);
  /** Отпустили раньше, чем микрофон включился (первый запрос разрешения) — остановить сразу после старта. */
  const stopAsked = useRef<'' | 'stop' | 'cancel'>('');

  async function begin() {
    try {
      const { startRecording } = await import('./recorder.ts'); // отдельный ленивый чанк
      rec.current = await startRecording({
        onLevel: (level, ms) => setSt((x) => (x.s === 'listening' ? { ...x, level, ms } : x)),
        onLimit: () => void end(),
      });
      setSt((x) => (x.s === 'listening' ? x : { s: 'listening', ms: 0, level: 0, tap: false }));
      if (stopAsked.current === 'cancel') cancel();
      else if (stopAsked.current === 'stop') void end();
      stopAsked.current = '';
    } catch (e) {
      const denied = (e as Error).name === 'NotAllowedError';
      setSt({ s: 'error', text: denied ? 'Microphone is blocked: allow it in Settings → Safari (or the app) → Microphone' : `Microphone unavailable: ${(e as Error).message}` });
    }
  }
  function cancel() {
    if (!rec.current) stopAsked.current = 'cancel';
    rec.current?.cancel();
    rec.current = null;
    setSt({ s: 'idle' });
  }
  async function end() {
    const r = rec.current;
    rec.current = null;
    if (!r) return void (stopAsked.current = 'stop');
    const out = await r.stop();
    if ('empty' in out) return setSt({ s: 'error', text: out.empty });
    setSt({ s: 'transcribing' });
    try {
      // язык по умолчанию — русский: на коротких фразах автоопределение whisper ошибается; другой — localStorage kityz.voiceLang
      const res = await fetch(`/api/voice?lang=${lang ?? voiceLang()}`, { method: 'POST', headers: { 'content-type': 'audio/wav', authorization: `Bearer ${getToken() ?? ''}` }, body: out.wav as BodyInit });
      const body = (await res.json()) as VoiceResult & { error?: string };
      if (!res.ok) return setSt({ s: 'error', text: body.error ?? `Voice failed (${res.status})` });
      setSt({ s: 'idle' });
      onResult(body);
    } catch {
      setSt({ s: 'error', text: 'Voice failed: no connection' });
    }
  }

  const onDown = (e: PointerEvent) => {
    if (st.s === 'transcribing') return;
    if (st.s === 'listening' && st.tap) return void end(); // режим «тап»: второй тап — стоп
    e.currentTarget.setPointerCapture(e.pointerId);
    down.current = { x: e.clientX, y: e.clientY, at: performance.now() };
    stopAsked.current = '';
    setSt({ s: 'listening', ms: 0, level: 0, tap: false });
    void begin();
  };
  const onMove = (e: PointerEvent) => {
    const d = down.current;
    if (d && (d.y - e.clientY > 60 || d.x - e.clientX > 60)) (down.current = null, cancel());
  };
  const onUp = () => {
    const d = down.current;
    down.current = null;
    if (!d) return;
    if (performance.now() - d.at < 300) return setSt((x) => (x.s === 'listening' ? { ...x, tap: true } : x)); // короткий тап — пишем до второго тапа
    void end();
  };

  const listening = st.s === 'listening';
  const sec = listening ? Math.floor(st.ms / 1000) : 0;
  return (
    <>
      <button
        type="button"
        className={`icon-btn mic${listening ? ' on' : ''}${listening && sec >= 50 ? ' warn' : ''}`}
        aria-label={listening ? (st.tap ? 'Tap to stop' : 'Release to send, swipe to cancel') : label}
        title={label}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={cancel}
        style={listening ? ({ '--level': st.level } as CSSProperties) : undefined}
      >
        {st.s === 'transcribing' ? '…' : <MicIcon />}
      </button>
      {listening && (
        <span className="mic-status small" role="status">
          0:{String(sec).padStart(2, '0')} {st.tap ? '· tap to stop' : '· swipe to cancel'}
        </span>
      )}
      {st.s === 'transcribing' && <span className="mic-status small muted" role="status">Listening back…</span>}
      {st.s === 'error' && (
        <span className="mic-status small error" role="alert" onClick={() => setSt({ s: 'idle' })}>
          {st.text}
        </span>
      )}
    </>
  );
}
