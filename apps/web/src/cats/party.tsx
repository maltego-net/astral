// Праздники и пасхалки в вебе (шаг 4.5): очередь праздников до появления кота на экране, чип-подпись,
// «пока тебя не было», котопарад и «все спят в коробке».
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { awayLine, chipText, clockLeft, splitMissed, type CelebrationMsg } from '@kityz/sprites';
import { api, useApi, useLive, type AgentView } from '../api.ts';
import { catOf } from './atlas.ts';
import { feed, shownOf } from './catStore.ts';
import { CatSprite, type Forced } from './CatSprite.tsx';
import { prefs } from './sound.tsx';

const queue: CelebrationMsg[] = [];
const chips = new Map<string, { text: string; until: number }>();
let away: CelebrationMsg[] = [];
let paradeAt = 0;
let names = new Map<string, string>();
let ver = 0;
const subs = new Set<() => void>();
const emit = () => (ver++, subs.forEach((f) => f()));
const subscribe = (f: () => void) => (subs.add(f), () => void subs.delete(f));
const useParty = () => useSyncExternalStore(subscribe, () => ver);
const nameOf = (id: string) => names.get(id) ?? id;
const CHIP_MS = 6_000;
const PARADE_MS = 12_000;
const reduced = typeof window !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

const ack = (c: CelebrationMsg) => void api(`/celebrations/${c.id}/shown`, { method: 'POST' }).catch(() => {});
/** Показать (если праздники / пасхалки включены) и подтвердить показ. */
function show(c: CelebrationMsg) {
  ack(c);
  if (!(c.kind === 'zoomies' ? prefs().eggs : prefs().celebrations)) return;
  feed(c.agentId, { t: 'celebrate', clip: c.kind === 'zoomies' ? 'zoomies' : c.kind === 'role' ? 'special' : 'prey', cat: catOf(c.agentId) });
  chips.set(c.agentId, { text: chipText(c, nameOf(c.agentId)), until: Date.now() + CHIP_MS });
  setTimeout(emit, CHIP_MS);
  emit();
}

/** Один раз на приложение (Shell): пропущенные при открытии, живые праздники, парад. */
export function useParties() {
  const { data: agents } = useApi<AgentView[]>('/agents');
  useEffect(() => {
    if (agents) (names = new Map(agents.map((a) => [a.id, a.name]))), emit();
  }, [agents]);
  useEffect(() => {
    void api<CelebrationMsg[]>('/celebrations?unseen=1')
      .then((list) => {
        const { play, rest } = splitMissed(list);
        queue.push(...play);
        away = rest;
        rest.forEach(ack);
        emit();
      })
      .catch(() => {});
    // праздник ждёт, пока его кот появится на экране (Crew; позже — остров 4.6)
    const t = setInterval(() => {
      for (let i = queue.length - 1; i >= 0; i--) if (shownOf(queue[i]!.agentId).size) show(queue.splice(i, 1)[0]!);
    }, 500);
    return () => clearInterval(t);
  }, []);
  useLive((d) => {
    if (d.type === 'celebrate') queue.push(d.data);
    if (d.type === 'easter_egg' && d.data.kind === 'parade' && prefs().eggs && !reduced) (paradeAt = Date.now()), setTimeout(emit, PARADE_MS), emit();
  });
}

/** Подпись под котом: «Epic done», «Dev had the 3am zoomies». */
export function CatChip({ agent }: { agent: string }) {
  useParty();
  const c = chips.get(agent);
  return c && Date.now() < c.until ? <span className="badge party-chip">{c.text}</span> : null;
}

/** «While you were away: 3 strong tasks. Lead finished an epic.» — со ссылками на задачи. */
export function AwayLine() {
  useParty();
  if (!away.length) return null;
  return (
    <div className="card away row">
      <span className="grow">
        {awayLine(away, nameOf)}{' '}
        {away.map((c) => (
          <a key={c.id} href={`#/task/${c.taskId}`} className="link small">
            {nameOf(c.agentId)}
          </a>
        )).reduce<ReactNode[]>((acc, el, i) => (i ? [...acc, ' · ', el] : [el]), [])}
      </span>
      <button className="secondary small" onClick={() => ((away = []), emit())} aria-label="Dismiss">
        ×
      </button>
    </div>
  );
}

const RUN: Forced = { clip: 'run', engine: null, halo: true, speed: 1, paused: false, step: 0 };

/** Котопарад: все коты по очереди пробегают по верхней кромке Crew. */
export function Parade({ agents }: { agents: AgentView[] }) {
  useParty();
  if (Date.now() - paradeAt > PARADE_MS) return null;
  return (
    <div className="parade" aria-hidden="true">
      {agents.map((a, i) => {
        const cat = catOf(a.id);
        return cat ? (
          <span key={a.id} style={{ animationDelay: `${i * 0.8}s` }}>
            <CatSprite agent={`parade:${a.id}`} catId={cat} forced={RUN} />
          </span>
        ) : null;
      })}
    </div>
  );
}

export function useTick(ms: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** «Все спят в коробке»: оба движка на лимите — коты вперемешку в коробке, над ней отсчёт до ближайшего сброса. */
export function CatBox({ agents, until }: { agents: AgentView[]; until: string }) {
  const now = useTick(30_000);
  useEffect(() => agents.forEach((a) => feed(`box:${a.id}`, { t: 'status', status: 'sleeping' })), [agents]);
  return (
    <div className="catbox">
      <div className="muted small">Both engines are out. Everyone is napping{until ? ` · back in ${clockLeft(until, now)}` : ''}</div>
      <div className="catbox-cats">
        {agents.map((a) => {
          const cat = catOf(a.id);
          return cat ? <CatSprite key={a.id} agent={`box:${a.id}`} catId={cat} /> : null;
        })}
      </div>
    </div>
  );
}
