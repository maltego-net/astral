// System → Vault (5.1): путь, git-режим и синхронизация, размер индекса, матрица «агент × зона», последние записи аудита.
// Полноценный экран заметок — шаг 5.4.
import { useState } from 'react';
import { useApi, useLive } from './api.ts';

interface VaultStatus {
  connected: boolean;
  path: string | null;
  git: 'off' | 'sync';
  sync: { state: string; lastSync: string | null; error: string | null } | null;
  events: { at: string; kind: string; text: string }[];
  indexSize: number;
  zones: string[];
  matrix: { agent: string; name: string; zones: Record<string, string[]> }[];
  warnings: string[];
}
interface AuditRow {
  id: number;
  at: string;
  who: string;
  op: string;
  path: string;
  zone: string | null;
}

const short = (ops: string[]) => ops.map((o) => (o.startsWith('append') ? 'a' : o[0])).join('') || '·';
const time = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export function VaultCard() {
  const { data: s, reload } = useApi<VaultStatus>('/vault/status');
  const [who, setWho] = useState('');
  const { data: audit, reload: reloadAudit } = useApi<AuditRow[]>(s?.connected ? `/vault/audit?limit=200${who ? `&agent=${who}` : ''}` : null);
  useLive((d) => {
    if (d.type === 'vault.sync') reload();
    if (d.type === 'vault.changed') reloadAudit();
  });
  if (!s) return null;
  if (!s.connected)
    return (
      <div className="card">
        <p className="muted small">Not connected. Set VAULT_PATH in .env and restart the orchestrator; npm run vault:sandbox makes a test vault.</p>
      </div>
    );
  return (
    <div className="card vault-card">
      <div className="row">
        <span className="muted small">{s.indexSize} notes indexed</span>
      </div>
      <div className="small ellipsis" title={s.path ?? ''}>
        {s.path}
      </div>
      <div className="muted small">
        Git: {s.git === 'off' ? 'off (on this PC git belongs to the notes app)' : `sync · ${s.sync?.state ?? '…'}${s.sync?.lastSync ? ` · last ${time(s.sync.lastSync)}` : ''}${s.sync?.error ? ` · ${s.sync.error}` : ''}`}
      </div>
      {s.warnings.map((w) => (
        <p key={w} className="error small">
          {w}
        </p>
      ))}
      {s.events.map((e) => (
        <div key={e.at + e.text} className="small">
          {time(e.at)} · {e.kind}: {e.text}
        </div>
      ))}
      <div className="table-wrap">
        <table className="vault-matrix">
          <caption className="muted small">What each agent may do: r read, w write, p propose, a append</caption>
          <thead>
            <tr>
              <th scope="col">Agent</th>
              {s.zones.map((z) => (
                <th key={z} scope="col">
                  {z}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {s.matrix.map((m) => (
              <tr key={m.agent}>
                <th scope="row">{m.name}</th>
                {s.zones.map((z) => (
                  <td key={z} title={(m.zones[z] ?? []).join(', ') || 'no access'}>
                    {short(m.zones[z] ?? [])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="row">
        <strong className="grow small">Audit</strong>
        <select value={who} onChange={(e) => setWho(e.target.value)} aria-label="Filter the audit by agent">
          <option value="">Everyone</option>
          <option value="me">Me</option>
          <option value="system">System</option>
          {s.matrix.map((m) => (
            <option key={m.agent} value={m.agent}>
              {m.name}
            </option>
          ))}
        </select>
      </div>
      <ul className="list vault-audit">
        {audit?.map((r) => (
          <li key={r.id} className="small">
            <span className="muted">{time(r.at)}</span> {r.who} · {r.op} · <span className="ellipsis">{r.path}</span>
          </li>
        ))}
        {audit?.length === 0 && <li className="muted small">Nothing yet.</li>}
      </ul>
    </div>
  );
}
