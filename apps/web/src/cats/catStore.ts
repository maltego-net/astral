// Состояние котов вне компонентов (шаг 4.3): карточка и профиль рисуют одного и того же кота — клип не начинается заново.
// Вход — живые дельты /ui: статус и движок агента, события его запуска.
import { useEffect } from 'react';
import { createCat, manifest, pokeStep, reduce, type CatState, type Engine, type Input, type Poke, type Status } from '@kityz/sprites';
import { useApi, useLive, type AgentView } from '../api.ts';
import { wake } from './clock.ts';

const cats = new Map<string, CatState>();
const jobAgent = new Map<string, string>();
const reduced = typeof window !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function getCat(agent: string): CatState {
  let c = cats.get(agent);
  if (!c) {
    c = createCat(agent, Date.now());
    if (reduced) c = reduce(c, { t: 'reducedMotion', on: true }, Date.now(), manifest);
    cats.set(agent, c);
  }
  return c;
}
// при reduced motion разовые клипы не играют — звуки (4.4) слушают тень кота с теми же входами, но с анимацией
const audible = new Map<string, CatState>();
export function feed(agent: string, input: Input) {
  cats.set(agent, reduce(getCat(agent), input, Date.now(), manifest));
  wake(); // часы могли уснуть до следующего кадра — новое состояние рисуем сразу
  if (reduced && input.t !== 'reducedMotion') audible.set(agent, reduce(audible.get(agent) ?? createCat(agent, Date.now()), input, Date.now(), manifest));
}
/** Какие коты сейчас на экране (canvas в viewport) — регистрирует <CatSprite>; нужно звукам и праздникам. */
const shown = new Map<string, Set<Element>>();
export function setShown(agent: string, el: Element, on: boolean) {
  const s = shown.get(agent) ?? new Set();
  if (on) s.add(el);
  else s.delete(el);
  shown.set(agent, s);
}
export const shownOf = (agent: string): ReadonlySet<Element> => shown.get(agent) ?? new Set();

/** «Не тыкай в кота» (4.5): реакция на тап и кадры, которые CatSprite показывает поверх машины состояний. */
const pokes = new Map<string, { p: Poke; show: { clip: string; frames: number[]; start: number; until: number } | null }>();
const UP = Math.max(0, manifest.clips.gaze?.frameNames?.indexOf('up') ?? 0);
export function poke(agent: string, now = Date.now()): 'mrrr' | 'huff' | null {
  const cur = pokes.get(agent) ?? { p: { taps: [], sulkUntil: 0 }, show: null };
  const r = pokeStep(cur.p, now);
  // мррр — смотрит вверх 2 кадра; распушился — первые кадры error (до кружки) и держит позу
  const show = r.react === 'mrrr' ? { clip: 'gaze', frames: [UP, UP], start: now, until: now + 500 } : r.react === 'huff' ? { clip: 'error', frames: [0, 1, 2, 3, 3, 3, 3], start: now, until: now + 1_400 } : cur.show;
  pokes.set(agent, { p: r.p, show });
  return r.react;
}
export function pokeFrame(agent: string, now: number): { clip: string; frame: number } | null {
  const s = pokes.get(agent)?.show;
  if (!s || now >= s.until) return null;
  return { clip: s.clip, frame: s.frames[Math.min(s.frames.length - 1, Math.floor(((now - s.start) * s.frames.length) / (s.until - s.start)))]! };
}

/** Коты для звуков: обычно — те же, что на экране. */
export const soundCats = (): ReadonlyMap<string, CatState> => (reduced ? audible : cats);

const statusOf = (a: AgentView): Status =>
  a.wait?.code === 'engine_exhausted' ? 'sleeping' : a.wait?.code === 'machine_offline' ? 'offline' : a.state === 'working' && a.jobStatus === 'running' ? 'working' : 'idle';

function applyAgent(a: AgentView, first: boolean) {
  if (a.jobId) jobAgent.set(a.jobId, a.id);
  feed(a.id, { t: 'engine', engine: (a.engine as Engine | null) ?? null });
  feed(a.id, { t: 'status', status: statusOf(a) });
  // при загрузке восстанавливаем, чем агент занят сейчас; «готово» прошлого запуска не проигрываем
  if (first && a.state === 'working' && a.lastEvent) feed(a.id, { t: 'event', e: a.lastEvent.event });
}

/** Подписка котов на живые данные — один раз на приложение (Shell). */
export function useCatFeed() {
  const { data } = useApi<AgentView[]>('/agents');
  useEffect(() => data?.forEach((a) => applyAgent(a, true)), [data]);
  useLive((d) => {
    if (d.type === 'agent.updated') applyAgent(d.data, false);
    if (d.type === 'job.event') {
      const agent = jobAgent.get(d.data.jobId);
      if (agent) feed(agent, { t: 'event', e: d.data.event });
    }
  });
}
