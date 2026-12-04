// System → Skills (как в Hermes): что установлено у движков агентов на машине — навыки Claude Code и Codex, плагины —
// и что есть в каталогах подключённых маркетплейсов. Только просмотр: ставит владелец сам командой (её можно скопировать).
import { useState } from 'react';
import type { SkillsCatalog } from '@kityz/core';
import { useApi, type Machine } from './api.ts';

const ENGINE = { claude: 'CLAUDE', codex: 'CODEX' } as const;

export function SkillsScreen() {
  const { data: machines } = useApi<Machine[]>('/machines');
  const online = machines?.filter((m) => m.online) ?? [];
  const [picked, setPicked] = useState('');
  const machine = picked || online[0]?.id || '';
  const { data, error, reload } = useApi<SkillsCatalog>(machine ? `/machines/${machine}/skills` : null);
  const [tab, setTab] = useState<'installed' | 'available'>('installed');
  const [query, setQuery] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  const has = (...s: string[]) => !q || s.join(' ').toLowerCase().includes(q);

  const installed = new Set(data?.plugins.map((p) => p.id) ?? []);
  const skills = data?.skills.filter((s) => has(s.name, s.description, s.source)) ?? [];
  const plugins = data?.plugins.filter((p) => has(p.id, p.description, ...p.skills)) ?? [];
  const available = data?.marketplaces.map((m) => ({ ...m, plugins: m.plugins.filter((p) => has(p.name, p.description, p.category)) })).filter((m) => m.plugins.length) ?? [];
  const availableCount = data?.marketplaces.reduce((n, m) => n + m.plugins.length, 0) ?? 0;
  const copy = (cmd: string) => void navigator.clipboard?.writeText(cmd).then(() => setCopied(cmd), () => {});
  // готовая команда для учётки агентов: вставить в SSH (Termius) на сервере как есть
  const cli = data?.host ? `sudo -u ${data.host.user} -H ${data.host.claude}` : 'claude';

  return (
    <section className="skills-screen">
      <header className="screen-head">
        <h1>Skills</h1>
        <div className="row muted small">
          <span className="grow">What the agents' engines have on {machine || '…'}: skills, plugins and the marketplace catalogs. Read-only.</span>
          {online.length > 1 && (
            <select value={machine} onChange={(e) => setPicked(e.target.value)} aria-label="Machine">
              {online.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}
                </option>
              ))}
            </select>
          )}
          <button className="small secondary" onClick={reload} disabled={!machine}>
            Refresh
          </button>
        </div>
      </header>
      {machines && !online.length && <p className="muted">No machine is online: the skills are read from the runner's machine.</p>}
      {error && <p className="error">{error}</p>}
      {data && (
        <>
          <div className="task-tools">
            <input type="search" className="task-search" placeholder="Search skills and plugins" aria-label="Search skills and plugins" value={query} onChange={(e) => setQuery(e.target.value)} />
            <div className="segmented" role="radiogroup" aria-label="Show">
              <button type="button" role="radio" aria-checked={tab === 'installed'} className={tab === 'installed' ? 'on' : ''} onClick={() => setTab('installed')}>
                Installed {data.skills.length + data.plugins.length}
              </button>
              <button type="button" role="radio" aria-checked={tab === 'available'} className={tab === 'available' ? 'on' : ''} onClick={() => setTab('available')}>
                Available {availableCount}
              </button>
            </div>
          </div>
          {tab === 'installed' ? (
            <>
              <div className="group">
                <h2 className="group-head">Plugins {plugins.length}</h2>
                <ul className="list skill-list">
                  {plugins.map((p) => (
                    <li key={p.id} className="skill-row">
                      <div className="row">
                        <strong className="grow">{p.name}</strong>
                        <span className="muted small">
                          {p.marketplace} · v{p.version || '?'} · {p.skills.length} skills · {p.enabled ? 'on' : 'off'}
                        </span>
                      </div>
                      {p.description && <div className="muted small">{p.description}</div>}
                    </li>
                  ))}
                  {!plugins.length && <li className="muted small">No plugins.</li>}
                </ul>
              </div>
              <div className="group">
                <h2 className="group-head">Skills {skills.length}</h2>
                <ul className="list skill-list">
                  {skills.map((s) => (
                    <li key={`${s.engine}:${s.source}:${s.name}`} className="skill-row">
                      <div className="row">
                        <strong className="grow">{s.name}</strong>
                        <span className="muted small">
                          [{ENGINE[s.engine]}] · {s.source}
                        </span>
                      </div>
                      {s.description && <div className="muted small">{s.description}</div>}
                    </li>
                  ))}
                  {!skills.length && <li className="muted small">No skills.</li>}
                </ul>
              </div>
            </>
          ) : (
            available.map((m) => (
              <div key={m.name} className="group">
                <div className="row skill-mk">
                  <h2 className="group-head grow">
                    {m.name} {m.plugins.length}
                  </h2>
                  <button className="small secondary" title={`${cli} plugin marketplace update ${m.name}`} onClick={() => copy(`${cli} plugin marketplace update ${m.name}`)}>
                    {copied === `${cli} plugin marketplace update ${m.name}` ? 'Copied' : 'Copy update command'}
                  </button>
                </div>
                <ul className="list skill-list">
                  {m.plugins.map((p) => {
                    const id = `${p.name}@${m.name}`;
                    const cmd = `${cli} plugin install ${id}`;
                    return (
                      <li key={id} className="skill-row">
                        <div className="row">
                          <strong className="grow">{p.name}</strong>
                          {p.category && <span className="muted small">{p.category}</span>}
                          {installed.has(id) ? (
                            <span className="badge">installed</span>
                          ) : (
                            <button className="small secondary" title={cmd} onClick={() => copy(cmd)}>
                              {copied === cmd ? 'Copied' : 'Copy install command'}
                            </button>
                          )}
                        </div>
                        {p.description && <div className="muted small">{p.description}</div>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          )}
        </>
      )}
    </section>
  );
}
