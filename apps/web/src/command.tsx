// Командная строка Ctrl+K: перейти куда угодно, написать агенту, поставить задачу — не открывая меню.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, useApi, type AgentView, type Task } from './api.ts';
import { agentLabel } from './entities/agents.ts';

interface Cmd { id: string; label: string; hint: string; run: () => void | Promise<void> }

const PLACES: [string, string, string][] = [
  ['team', 'Crew', 'who is working on what'],
  ['board', 'Board', 'tasks of the team and mine'],
  ['approvals', 'Inbox', 'approvals waiting for you'],
  ['reminders', 'Life', 'today, reminders'],
  ['calendar', 'Calendar', 'events and free time'],
  ['notes', 'Notes', 'the Obsidian vault'],
  ['money', 'Money', 'spending and the month'],
  ['learn', 'Learn', 'cards to review today'],
  ['system/integrations', 'Integrations', 'services for Home widgets'],
  ['brief', 'Brief', 'morning brief'],
  ['system/activity', 'Activity', 'limits, server health'],
  ['system/memory', 'Memory', 'what agents remember'],
  ['system/skills', 'Skills', 'skills library'],
  ['system', 'System', 'settings, sound, machines'],
];
// у кода и дизайна задача без репозитория бессмысленна: открываем её, репо и Run — там
const NEEDS_REPO = new Set(['dev', 'design', 'sec']);

export function CommandPalette({ onClose, onNote }: { onClose: () => void; onNote: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const agents = useApi<AgentView[]>('/agents').data ?? [];
  useEffect(() => ref.current?.showModal(), []);
  const go = (hash: string) => (onClose(), (location.hash = `#/${hash}`));

  const cmds = useMemo<Cmd[]>(() => {
    const text = q.trim();
    const s = text.toLowerCase();
    const list: Cmd[] = [
      ...agents.map((a) => ({ id: `chat-${a.id}`, label: `Chat with ${agentLabel(a.id)}`, hint: a.role, run: () => go(`chat/${a.id}`) })),
      { id: 'chat-team', label: 'Team channel', hint: 'everyone', run: () => go('chat/team') },
      ...PLACES.map(([h, l, hint]) => ({ id: `go-${h}`, label: l, hint, run: () => go(h) })),
      { id: 'note', label: 'Open note…', hint: 'Ctrl+O', run: () => (onClose(), onNote()) },
    ];
    const found = s ? list.filter((c) => `${c.label} ${c.hint}`.toLowerCase().includes(s)) : list;
    if (!text || found.length > 2) return found;
    // свободный текст → написать агенту или поставить ему задачу
    return [
      ...found,
      ...agents.map((a) => ({
        id: `msg-${a.id}`, label: `Message ${agentLabel(a.id)}: “${text}”`, hint: 'send and open the chat',
        run: async () => {
          await api(`/agents/${a.id}/messages`, { method: 'POST', body: { text } });
          go(`chat/${a.id}`);
        },
      })),
      ...agents.map((a) => ({
        id: `task-${a.id}`, label: `Task for ${agentLabel(a.id)}: “${text.slice(0, 80)}”`, hint: NEEDS_REPO.has(a.id) ? 'opens the task: pick the repo, then Run' : a.id === 'lead' ? 'Lead plans it' : 'starts now',
        run: async () => {
          const t = await api<Task>('/tasks', { method: 'POST', body: { title: text.slice(0, 200), details: text, assignee: a.id, ...(a.id === 'lead' && { kind: 'epic' as const }) } });
          if (!NEEDS_REPO.has(a.id)) await api(`/tasks/${t.id}/run`, { method: 'POST' });
          go(`task/${t.id}`);
        },
      })),
    ];
  }, [q, agents]);

  const pick = (c: Cmd | undefined) => c && void Promise.resolve(c.run()).catch((e: Error) => setError(e.message));
  return (
    <dialog ref={ref} className="sheet switcher" onClose={onClose} aria-label="Command">
      <input
        value={q}
        autoFocus
        placeholder="Go to, chat, or type a task…"
        aria-label="Command"
        onChange={(e) => (setQ(e.target.value), setI(0), setError(null))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') (e.preventDefault(), setI(Math.min(i + 1, cmds.length - 1)));
          if (e.key === 'ArrowUp') (e.preventDefault(), setI(Math.max(i - 1, 0)));
          if (e.key === 'Enter') (e.preventDefault(), pick(cmds[i]));
        }}
      />
      {error && <p className="error">{error}</p>}
      <ul className="notes-list" role="listbox" aria-label="Commands">
        {cmds.slice(0, 14).map((c, j) => (
          <li key={c.id}>
            <button className={j === i ? 'on' : ''} onClick={() => pick(c)} role="option" aria-selected={j === i}>
              <span className="notes-title">{c.label}</span>
              <span className="muted small ellipsis">{c.hint}</span>
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  );
}
