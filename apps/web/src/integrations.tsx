// System → Integrations: подключаемые модули Home. Включить, выключить, добавить ключ. Ключ уходит на сервер один раз
// и обратно не показывается — только «ключ сохранён».
import { useState, type FormEvent } from 'react';
import { api, useApi } from './api.ts';

interface IntegrationView {
  id: string;
  name: string;
  description: string;
  auth: 'none' | 'key';
  keyLabel: string | null;
  enabled: boolean;
  hasKey: boolean;
  missing: string | null;
}

export function Integrations() {
  const { data, setData, error: loadError } = useApi<IntegrationView[]>('/integrations');
  const [error, setError] = useState<string | null>(null);
  const update = (id: string, body: { enabled?: boolean; key?: string | null }) =>
    api<IntegrationView>(`/integrations/${id}`, { method: 'PATCH', body }).then(
      (v) => (setError(null), setData((list) => list && list.map((x) => (x.id === v.id ? v : x)))),
      (e: Error) => setError(e.message),
    );
  return (
    <section className="integrations">
      <header className="screen-head">
        <h1>Integrations</h1>
        <div className="muted small">Services that add widgets to Home. Keys are stored encrypted on the server and never shown again.</div>
      </header>
      {(loadError || error) && <p className="error" role="alert">{loadError ?? error}</p>}
      <ul className="integ-list">
        {data?.map((i) => (
          <li key={i.id} className="card integ">
            <div className="integ-head">
              <span className="grow">
                <strong>{i.name}</strong>
                <span className="muted small">{i.description}</span>
              </span>
              <label className="switch" title={i.enabled ? 'Turn off' : 'Turn on'}>
                <input type="checkbox" role="switch" checked={i.enabled} onChange={(e) => void update(i.id, { enabled: e.target.checked })} aria-label={`${i.name} on`} />
                <span aria-hidden="true" />
              </label>
            </div>
            <p className={`small integ-state${i.enabled && !i.missing ? ' ok' : ''}`}>
              {!i.enabled ? 'Off' : i.missing ? (
                <>
                  Needs setup: {i.missing}
                  {i.id === 'weather' && (
                    <>
                      {' '}
                      <a href="#/brief">Open Brief</a>
                    </>
                  )}
                </>
              ) : 'On — showing on Home'}
            </p>
            {i.auth === 'key' && <KeyField i={i} onSave={(key) => update(i.id, { key })} />}
          </li>
        ))}
      </ul>
      <p className="muted small">More services come as modules of the app itself: each one is reviewed code, not a plugin from the internet.</p>
    </section>
  );
}

function KeyField({ i, onSave }: { i: IntegrationView; onSave: (key: string | null) => Promise<unknown> }) {
  const [key, setKey] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (key.trim()) void onSave(key.trim()).then(() => setKey(''));
  };
  return (
    <form className="integ-key" onSubmit={submit}>
      <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={i.hasKey ? `${i.keyLabel ?? 'Key'} saved · paste a new one to replace` : `Paste the ${i.keyLabel ?? 'key'}`} aria-label={i.keyLabel ?? 'Key'} />
      <button type="submit" className="small primary" disabled={!key.trim()}>
        Save
      </button>
      {i.hasKey && (
        <button type="button" className="small danger" onClick={() => void onSave(null)}>
          Remove
        </button>
      )}
    </form>
  );
}
