// Окно настроек: адрес оркестратора, токен устройства (уходит в Windows Credential Manager и обратно в JS не возвращается).
import { StrictMode, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import '@kityz/web/src/fonts.css';
import '@kityz/web/src/styles.css';

const PROTOCOL = 1;

interface View {
  url: string | null;
  hasToken: boolean;
  hideInFullscreen: boolean;
  autostart: boolean;
}

function Settings() {
  const [v, setV] = useState<View | null>(null);
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [status, setStatus] = useState<{ text: string; ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void invoke<View>('settings_get').then((x) => (setV(x), setUrl(x.url ?? '')));
  }, []);
  if (!v) return null;

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      setStatus({ text: String(e), ok: false });
    } finally {
      setBusy(false);
    }
  };
  const test = () =>
    run(async () => {
      const r = await invoke<{ version: string | null; protocol: number | null; auth: boolean }>('settings_test', { url, token: token || null });
      if (r.protocol !== PROTOCOL) return setStatus({ text: `Orchestrator ${r.version ?? '?'} speaks another protocol — update the desktop app`, ok: false });
      setStatus(r.auth ? { text: `Connected · orchestrator ${r.version}`, ok: true } : { text: `Orchestrator ${r.version} is reachable, but the token was rejected`, ok: false });
    });
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await invoke('settings_save', { s: { url, token: token || null, hideInFullscreen: v.hideInFullscreen, autostart: v.autostart } });
      setToken('');
      setV(await invoke<View>('settings_get'));
      setStatus({ text: 'Saved', ok: true });
    });
  };
  const forget = () =>
    run(async () => {
      await invoke('settings_forget');
      setV(await invoke<View>('settings_get'));
      setStatus({ text: 'Token removed from this PC', ok: true });
    });

  return (
    <main className="screen settings-window">
      <h1>Kityz</h1>
      <form className="card stack" onSubmit={save}>
        <label>
          Orchestrator URL
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://your-pc.tailnet.ts.net" required autoFocus={!v.url} />
        </label>
        <label>
          Device token {v.hasToken && <span className="muted small">· saved in Windows Credential Manager</span>}
          <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={v.hasToken ? 'Leave empty to keep the saved token' : 'Paste the token from DEVICE_TOKENS'} autoComplete="off" />
        </label>
        <label className="row">
          <input type="checkbox" checked={v.hideInFullscreen} onChange={(e) => setV({ ...v, hideInFullscreen: e.target.checked })} />
          Hide the island in fullscreen apps
        </label>
        <label className="row">
          <input type="checkbox" checked={v.autostart} onChange={(e) => setV({ ...v, autostart: e.target.checked })} />
          Start with Windows
        </label>
        {status && <p className={status.ok ? 'muted' : 'error'} role="status">{status.text}</p>}
        <div className="row">
          <button type="button" className="secondary" disabled={busy || !url} onClick={() => void test()}>
            Test connection
          </button>
          <button type="submit" disabled={busy || !url}>
            Save
          </button>
        </div>
        <div className="row">
          {v.hasToken && (
            <button type="button" className="link danger" onClick={() => void forget()}>
              Forget token
            </button>
          )}
          <button type="button" className="link" onClick={() => void getCurrentWindow().close()}>
            Close
          </button>
        </div>
      </form>
      <p className="muted small">Shortcut: Ctrl+Alt+K shows or hides the island. Move the mouse to the top edge of the screen to open it.</p>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Settings />
  </StrictMode>,
);
