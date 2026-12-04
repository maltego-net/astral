// Остров (шаг 4.6): что показывает пилюля — чистая функция от входов и времени, без DOM. Остров в Tauri (4.8) возьмёт её же.
import { redactSecrets, type AgentEvent, type Approval } from '@kityz/core';

export type Mode = 'rest' | 'active' | 'attention' | 'open' | 'drop' | 'transfer' | 'notice' | 'offline';
export type Stage = 'uploading' | 'checking' | 'ready' | 'error';

export interface IslandAgent {
  id: string;
  name: string;
  running: boolean;
  lastEvent: { at: string; event: AgentEvent } | null;
}
export interface Transfer {
  id: string;
  agent: string;
  name: string;
  stage: Stage;
  /** 0..1 */
  progress: number;
}
export interface Notice {
  text: string;
  tone: 'ok' | 'bad';
  until: number;
}
export interface IslandInput {
  agents: readonly IslandAgent[];
  pending: readonly Approval[];
  transfers: readonly Transfer[];
  notice: Notice | null;
  /** Когда отвалился /ui; null — на связи. */
  offlineSince: number | null;
  open: boolean;
  dragging: boolean;
  showSteps: boolean;
}
export interface IslandView {
  mode: Mode;
  /** Главная строка: кто и что. */
  primary: { agent: string | null; text: string } | null;
  /** Работающие агенты (свежий первым) — аватары «+N». */
  items: readonly IslandAgent[];
  counters: { pending: number; running: number };
}

/** Офлайн показываем не сразу: короткий обрыв (сон телефона, переподключение) не повод мигать. */
export const OFFLINE_AFTER_MS = 5_000;
export const STEP_MAX = 80;
const STEP_EVENTS = new Set<AgentEvent['type']>(['reading', 'editing', 'running']);
const VERB: Partial<Record<AgentEvent['type'], string>> = { reading: 'reading', editing: 'editing', running: 'running' };

/** Шаг агента одной строкой: только текст (без markdown и ссылок), ≤ 80 символов, секреты вырезаны. */
export function stepText(e: AgentEvent): string | null {
  if (!STEP_EVENTS.has(e.type)) return null;
  const what = e.type === 'running' ? e.command : 'path' in e ? e.path : undefined;
  const plain = redactSecrets(`${VERB[e.type]} ${what ?? ''}`)
    .replace(/[`*_~#>[\]()!|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > STEP_MAX ? `${plain.slice(0, STEP_MAX - 1)}…` : plain;
}

const at = (a: IslandAgent) => (a.lastEvent ? Date.parse(a.lastEvent.at) : 0);

export function islandView(i: IslandInput, now: number): IslandView {
  const items = i.agents.filter((a) => a.running).sort((a, b) => at(b) - at(a));
  const counters = { pending: i.pending.length, running: items.length };
  const oldest = [...i.pending].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  const name = (id: string) => i.agents.find((a) => a.id === id)?.name ?? id;
  const transfer = i.transfers.find((t) => t.stage !== 'ready' && t.stage !== 'error');
  const v = (mode: Mode, primary: IslandView['primary'] = null): IslandView => ({ mode, primary, items, counters });

  if (i.dragging) return v('drop');
  if (i.open) return v('open');
  if (oldest) return v('attention', { agent: oldest.agent, text: `${name(oldest.agent)} wants: ${oldest.text}` });
  if (transfer) return v('transfer', { agent: transfer.agent, text: transfer.name });
  if (i.notice && now < i.notice.until) return v('notice', { agent: null, text: i.notice.text });
  if (i.offlineSince !== null && now - i.offlineSince >= OFFLINE_AFTER_MS) return v('offline', { agent: null, text: 'Offline · reconnecting' });
  const lead = items[0];
  if (lead) {
    const step = i.showSteps && lead.lastEvent ? stepText(lead.lastEvent.event) : null;
    return v('active', { agent: lead.id, text: step ? `${lead.name} · ${step}` : `${lead.name} is working` });
  }
  return v('rest');
}
