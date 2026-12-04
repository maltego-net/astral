// /system/sprites (шаги 4.2–4.3): все коты во всех клипах, переключатели ошейника, размера, halo и скорости,
// живой режим (машина состояний на кнопках) и отчёт sprites:check.
import { useState } from 'react';
import { AgentEvent, type AgentEventType } from '@kityz/core';
import { frameAt, manifest, type Engine, type Input } from '@kityz/sprites';
import { CatSprite, type CatSize } from './CatSprite.tsx';
import { isPlaceholder } from './atlas.ts';
import { feed, getCat } from './catStore.ts';
import { boardPlay } from './sound.tsx';

type Report = { at: string; cats: { id: string; status: string; errors: string[]; warnings: string[] }[]; warnings: string[] };
const reports = import.meta.glob<Report>('../../../../packages/sprites/dist/check-report.json', { import: 'default', eager: true });
const report = Object.values(reports)[0];
const CLIPS = [...Object.keys(manifest.clips), 'special'];
const SAMPLE: Record<AgentEventType, AgentEvent> = {
  started: { type: 'started' },
  thinking: { type: 'thinking' },
  reading: { type: 'reading', path: 'src/math.js' },
  editing: { type: 'editing', path: 'src/math.js' },
  running: { type: 'running', command: 'npm test' },
  needs_approval: { type: 'needs_approval', action: 'npm install' },
  waiting_for_user: { type: 'waiting_for_user', question: 'REST or GraphQL?' },
  message: { type: 'message', text: 'hi' },
  limit_reached: { type: 'limit_reached' },
  limit_warning: { type: 'limit_warning' },
  engine_switched: { type: 'engine_switched', from: 'claude', to: 'codex', reason: 'usage limit' },
  error: { type: 'error', message: 'boom' },
  done: { type: 'done', summary: 'ok' },
  usage: { type: 'usage', input: 1200, output: 300 },
};

export function SpritesPreview() {
  const [engine, setEngine] = useState<Engine | null>('claude');
  const [size, setSize] = useState<CatSize>(64);
  const [halo, setHalo] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [paused, setPaused] = useState(false);
  const [step, setStep] = useState(0);
  const forced = (clip: string) => ({ clip, engine, halo, speed, paused, step });
  return (
    <section className="sprites">
      <header className="screen-head">
        <h1>Cat sprites</h1>
        <div className="muted small">Every cat in every clip. Placeholders turn real as soon as a sheet lands in packages/sprites/dist/cats.</div>
      </header>
      <div className="row">
        <select value={engine ?? ''} onChange={(e) => setEngine((e.target.value || null) as Engine | null)} aria-label="Collar">
          <option value="claude">Claude collar</option>
          <option value="codex">Codex collar</option>
          <option value="">No engine</option>
        </select>
        <select value={size} onChange={(e) => setSize(Number(e.target.value) as CatSize)} aria-label="Size">
          {manifest.displaySizes.map((s) => (
            <option key={s} value={s}>
              {s} px
            </option>
          ))}
        </select>
        <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="Speed">
          {[0.5, 1, 2].map((s) => (
            <option key={s} value={s}>
              ×{s}
            </option>
          ))}
        </select>
        <label className="chip row">
          <input type="checkbox" checked={halo} onChange={(e) => setHalo(e.target.checked)} /> Halo
        </label>
        <button className="secondary small" onClick={() => setPaused(!paused)}>
          {paused ? 'Play' : 'Pause'}
        </button>
        {paused && (
          <button className="secondary small" onClick={() => setStep(step + 1)}>
            Next frame
          </button>
        )}
      </div>

      <Live />
      <SoundBoard />

      <div className="table-wrap">
        <table className="sprite-grid">
          <thead>
            <tr>
              <th />
              {CLIPS.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Object.entries(manifest.cats).map(([id, cat]) => (
              <tr key={id}>
                <th>
                  {id}
                  <div>
                    <span className={`badge ${isPlaceholder(id) ? '' : 'engine-codex'}`}>{isPlaceholder(id) ? 'placeholder' : 'real'}</span>
                  </div>
                </th>
                {CLIPS.map((c) => (
                  <td key={c}>
                    <CatSprite agent={cat.agent} size={size} forced={forced(c)} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {report && (
        <details className="small">
          <summary>sprites:check · {new Date(report.at).toLocaleString('en-GB')}</summary>
          <ul className="list">
            {report.cats.map((c) => (
              <li key={c.id}>
                <strong>{c.id}</strong> {c.status}
                {[...c.errors, ...c.warnings].map((p) => (
                  <div key={p} className={c.errors.includes(p) ? 'error' : 'muted'}>
                    {p}
                  </div>
                ))}
              </li>
            ))}
            {report.warnings.map((w) => (
              <li key={w} className="muted">
                {w}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** Звуковая доска: кнопка на каждый звук; «Ignore rules» — проверка синтеза в обход правил и лимита. */
function SoundBoard() {
  const [force, setForce] = useState(true);
  return (
    <div className="card row">
      <strong>Sounds</strong>
      {manifest.sounds.map((id) => (
        <button key={id} className="chip" onClick={() => void boardPlay(id, force)}>
          {id}
        </button>
      ))}
      <label className="chip row">
        <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} /> Ignore rules
      </label>
    </div>
  );
}

/** Живой режим: кот-песочница («preview:<cat>») с машиной состояний на кнопках и логом переходов. */
function Live() {
  const [cat, setCat] = useState('kevin');
  const [log, setLog] = useState<string[]>([]);
  const key = `preview:${cat}`;
  const send = (label: string, i: Input) => {
    feed(key, i);
    setTimeout(() => setLog((l) => [`${new Date().toLocaleTimeString('en-GB')} ${label} → ${frameAt(getCat(key), Date.now(), manifest).clip}`, ...l].slice(0, 12)), 30);
  };
  return (
    <div className="card live">
      <div className="row">
        <strong>Live</strong>
        <select value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Cat">
          {Object.keys(manifest.cats).map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
      </div>
      <div className="row nowrap live-stage">
        <div
          className="avatar"
          onDragOver={(e) => e.preventDefault()}
          onDragEnter={() => send('dragOver', { t: 'dragOver', on: true })}
          onDragLeave={() => send('dragLeave', { t: 'dragOver', on: false })}
          onDrop={(e) => {
            e.preventDefault();
            send('drop', { t: 'drop', dir: 1 });
            setTimeout(() => send('upload ok', { t: 'uploadResult', ok: true }), 2_000);
          }}
        >
          <CatSprite agent={key} catId={cat} />
        </div>
        <ol className="muted small live-log">
          {log.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ol>
      </div>
      <div className="row">
        {AgentEvent.options.map((o) => {
          const t = o.shape.type.value as AgentEventType;
          return (
            <button key={t} className="chip" onClick={() => send(t, { t: 'event', e: SAMPLE[t] })}>
              {t}
            </button>
          );
        })}
      </div>
      <div className="row">
        {(['idle', 'working', 'sleeping', 'offline'] as const).map((st) => (
          <button key={st} className="chip" onClick={() => send(`status ${st}`, { t: 'status', status: st })}>
            status: {st}
          </button>
        ))}
        {(['claude', 'codex'] as const).map((e) => (
          <button key={e} className="chip" onClick={() => send(`engine ${e}`, { t: 'engine', engine: e })}>
            engine: {e}
          </button>
        ))}
        <button className="chip" onClick={() => (send('drop', { t: 'drop', dir: 1 }), setTimeout(() => send('upload failed', { t: 'uploadResult', ok: false }), 2_000))}>
          catch → fail
        </button>
      </div>
      <p className="muted small">Drag any file onto the cat to test catching; on desktop it follows your cursor when idle.</p>
    </div>
  );
}
