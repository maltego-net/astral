// Уведомления (2.7) и время напоминаний «весь день» (5.2) — карточка экрана Today. Сами напоминания создаются быстрым вводом Today.
import { useEffect, useState } from 'react';
import { api, useApi, useLive } from './api.ts';

// ---------------- уведомления ----------------

type PushState = 'loading' | 'unsupported' | 'off' | 'on' | 'denied';

function keyBytes(base64url: string) {
  const s = atob(base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function PushCard() {
  const [state, setState] = useState<PushState>('loading');
  const [note, setNote] = useState<string | null>(null);
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  useEffect(() => {
    if (!supported) return setState('unsupported');
    void navigator.serviceWorker.ready
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => setState(Notification.permission === 'denied' ? 'denied' : sub ? 'on' : 'off'));
  }, [supported]);

  const enable = async () => {
    setNote(null);
    try {
      const { publicKey } = await api<{ publicKey: string | null }>('/push/key');
      if (!publicKey) return setNote('VAPID keys are not set on the server (npm run vapid).');
      if ((await Notification.requestPermission()) !== 'granted') return setState('denied');
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
      await api('/push/subscribe', { method: 'POST', body: sub.toJSON() });
      setState('on');
    } catch (e) {
      setNote((e as Error).message);
    }
  };
  const disable = async () => {
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (sub) {
      await api('/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
      await sub.unsubscribe();
    }
    setState('off');
  };
  const test = async () => {
    const { sent } = await api<{ sent: number }>('/push/test', { method: 'POST' });
    setNote(sent ? `Sent to ${sent} device(s).` : 'No subscription received it.');
  };

  return (
    <div className="card push">
      <div className="row">
        {state === 'on' && (
          <>
            <span className="muted small">on</span>
            <button className="small" onClick={() => void test()}>
              Test
            </button>
            <button className="small link" onClick={() => void disable()}>
              Turn off
            </button>
          </>
        )}
        {state === 'off' && (
          <button className="small" onClick={() => void enable()}>
            Turn on
          </button>
        )}
      </div>
      {state === 'unsupported' && <p className="muted small">On iPhone: Share → Add to Home Screen, open Astral from there and turn them on here.</p>}
      {state === 'denied' && <p className="muted small">Notifications are blocked for this site in the browser settings.</p>}
      {note && <p className="muted small">{note}</p>}
      <ReminderTime />
    </div>
  );
}

interface Notify {
  defaultReminderTime: string;
}

/** Во сколько звенят напоминания задач «на весь день». */
function ReminderTime() {
  const { data, setData } = useApi<Notify>('/settings/notifications');
  const [error, setError] = useState<string | null>(null);
  useLive((d) => d.type === 'settings.updated' && setData(d.data as Notify));
  if (!data) return null;
  const save = (defaultReminderTime: string) =>
    api<Notify>('/settings/notifications', { method: 'PUT', body: { defaultReminderTime } }).then(
      (n) => (setData(n), setError(null)),
      (e: Error) => setError(e.message),
    );
  return (
    <>
      <label className="row small">
        All-day reminders at
        <input type="time" value={data.defaultReminderTime} aria-label="All-day reminder time" onChange={(e) => e.target.value && void save(e.target.value)} />
      </label>
      {error && <p className="error small">{error}</p>}
    </>
  );
}
