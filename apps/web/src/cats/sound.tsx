// Звуки Astral в вебе: настройки устройства, движок (@kityz/sprites), синтез ../sound/synth.ts, карточка в System.
// Звучат события агентов (job.event), не кадры анимации. Правила: видимая вкладка, не тихие часы, лимит частоты
// (раз в 700 мс всего, раз в 10 с на один и тот же звук запуска). Единственный зовущий звук — «ждёт тебя».
import { useEffect, useSyncExternalStore } from 'react';
import type { AgentEvent } from '@kityz/core';
import { allowed, createAudio, createLimiter, inQuietHours, type Gate, type Synth } from '@kityz/sprites';
import { play } from '../sound/synth.ts';
import { useApi, useLive } from '../api.ts';
import { toast } from './attach.ts';

const synth = play as unknown as Synth;

export interface SoundSettings {
  on: boolean;
  volume: number;
  /** Категория «cats» — теперь звуки агентов (ключ оставлен ради сохранённых настроек). */
  cats: boolean;
  ui: boolean;
  typing: boolean;
  celebrations: boolean;
  eggs: boolean;
  /** Шаги агента в десктоп-острове. */
  islandSteps: boolean;
}
const DEFAULTS: SoundSettings = { on: true, volume: 0.4, cats: true, ui: false, typing: false, celebrations: true, eggs: true, islandSteps: true };
const KEY = 'kityz.sound';
// typing (тики «расшифровки» заголовков) больше не звучит — расшифровку убрали; ключ остался ради сохранённых настроек
const CATEGORIES = ['cats', 'ui'] as const;
const LABEL: Record<(typeof CATEGORIES)[number], string> = { cats: 'Agents', ui: 'UI clicks' };
/** Событие агента → звук. Остальные события молчат. */
const EVENT_SOUND: Partial<Record<AgentEvent['type'], string>> = {
  needs_approval: 'signal',
  waiting_for_user: 'signal',
  done: 'resolve',
  error: 'fault',
  engine_switched: 'shift',
  started: 'boot',
  limit_reached: 'idle',
};

function load(): SoundSettings {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<SoundSettings>) };
  } catch {
    return DEFAULTS;
  }
}
let settings = load();
let quiet: { hours: string | null; tz?: string } = { hours: '23:00-08:00' }; // до ответа /settings — по часам устройства
let ver = 0;
const subs = new Set<() => void>();
const emit = () => (ver++, subs.forEach((f) => f()));
const subscribe = (f: () => void) => (subs.add(f), () => void subs.delete(f));

const audio = createAudio({ create: () => new AudioContext(), synth, win: window, doc: document, nav: navigator as { audioSession?: { type: string } }, enabled: () => settings.on });
audio.subscribe(emit);
function apply() {
  audio.setLevel('master', settings.on ? settings.volume : 0);
  for (const k of CATEGORIES) audio.setLevel(k, settings[k] ? 1 : 0);
}
apply();

export const prefs = () => settings;
/** Настройки устройства с подпиской (перерисовка при смене). */
export function usePrefs(): SoundSettings {
  useSyncExternalStore(subscribe, () => ver);
  return settings;
}

export function setSound(p: Partial<SoundSettings>) {
  settings = { ...settings, ...p };
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {}
  apply();
  emit();
}

const quietNow = (now: number) => inQuietHours(now, quiet.hours, quiet.tz);
// сущности не регистрируют видимость: звучит любой агент, но только на видимой вкладке
const gate = (now: number): Gate => ({
  enabled: settings.on,
  categories: { cats: settings.cats, ui: settings.ui, typing: settings.typing },
  tabVisible: document.visibilityState === 'visible',
  quiet: quietNow(now),
  catVisible: () => true,
});
const limiter = createLimiter();

/** Звук события запуска (через правила и лимит частоты). */
function onEvent(jobId: string, e: AgentEvent) {
  const id = EVENT_SOUND[e.type];
  if (!id) return;
  const now = Date.now();
  const req = { cat: jobId, id, category: 'cats' as const };
  if (allowed(req, gate(now)) && limiter.pick([req], now)) audio.play(id, 'cats');
}

/** Клики кнопок — категория UI (по умолчанию выключена), без лимита: это отклик на мой тап. */
addEventListener(
  'pointerdown',
  (e) => {
    if (!(e.target as Element | null)?.closest?.('button')) return;
    if (allowed({ cat: '', id: 'click', category: 'ui' }, gate(Date.now()))) audio.play('click', 'ui');
  },
  { capture: true, passive: true },
);

/** Один раз на приложение (Shell). */
export function useSound() {
  const { data } = useApi<{ quietHours: string | null; tz: string }>('/settings');
  useEffect(() => {
    if (data) (quiet = { hours: data.quietHours, tz: data.tz }), emit();
  }, [data]);
  useEffect(() => {
    try {
      if (!localStorage.getItem('astral.soundHint')) {
        localStorage.setItem('astral.soundHint', '1');
        toast('Agents make sounds now. System → Sound');
      }
    } catch {}
  }, []);
  useLive((d) => d.type === 'job.event' && onEvent(d.data.jobId, d.data.event));
}

/** Короткий отклик на тап (старый вызов из CatSprite). */
let lastTap = 0;
export function tapSound() {
  const now = Date.now();
  if (now - lastTap < 700 || !allowed({ cat: '', id: 'boot', category: 'cats' }, gate(now))) return;
  lastTap = now;
  audio.play('boot', 'cats');
}

/** Звуковая доска превью: force — в обход правил и лимита (проверка синтеза). */
export async function boardPlay(id: string, force: boolean) {
  await audio.unlock();
  if (!force) {
    const r = { cat: 'preview:board', id, category: 'cats' as const };
    if (!allowed(r, gate(Date.now())) || !limiter.pick([r], Date.now())) return toast(`${id}: held back by the sound rules`);
  }
  audio.play(id, 'cats');
}

function statusText() {
  if (!settings.on) return 'Sound is off';
  if (quietNow(Date.now())) return 'Muted by quiet hours';
  return audio.state() === 'ready' ? 'Ready' : 'Tap anywhere to enable sound';
}

/** Прослушать палитру: по кнопке на каждый звук. */
const SAMPLES: [string, string][] = [
  ['signal', 'Waiting'],
  ['resolve', 'Done'],
  ['fault', 'Error'],
  ['shift', 'Engine switch'],
  ['boot', 'Started'],
  ['idle', 'Limit'],
];

/** System → Sound. Настройки — только на этом устройстве. */
export function SoundCard() {
  useSyncExternalStore(subscribe, () => ver);
  const s = settings;
  return (
    <div className="card sound" id="sound">
      <div className="row">
        <span className="muted small">{statusText()}</span>
      </div>
      <div className="row nowrap">
        <label className="chip row">
          <input type="checkbox" checked={s.on} onChange={(e) => setSound({ on: e.target.checked })} /> On
        </label>
        <input type="range" min={0} max={1} step={0.05} value={s.volume} disabled={!s.on} onChange={(e) => setSound({ volume: Number(e.target.value) })} aria-label="Volume" />
      </div>
      <div className="row">
        {CATEGORIES.map((k) => (
          <label key={k} className="chip row">
            <input type="checkbox" checked={s[k]} onChange={(e) => setSound({ [k]: e.target.checked })} /> {LABEL[k]}
          </label>
        ))}
      </div>
      <div className="row" aria-label="Listen">
        {SAMPLES.map(([id, label]) => (
          <button key={id} className="secondary small" onClick={() => void audio.unlock().then(() => audio.play(id, 'cats'))}>
            {label}
          </button>
        ))}
      </div>
      <p className="muted small">
        Quiet hours {quiet.hours ?? 'off'}
        {quiet.tz ? ` (${quiet.tz})` : ''}: entities only move, no sound. Set QUIET_HOURS in .env. These settings live on this device only.
      </p>
    </div>
  );
}
