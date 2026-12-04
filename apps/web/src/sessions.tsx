// Экран сессии (#/s и #/s/<id>), как чат в Claude desktop: тихая колонка сообщений, ход работы, одобрения; внизу ввод с движком, моделью и усилием.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { api, upsert, useApi, useLive, type Machine, type Session, type SessionMessage } from './api.ts';
import { Pending } from './approvals.tsx';
import { toast } from './cats/attach.ts';
import { autoGrow } from './icons.tsx';
import { EFFORTS, FeedRow, SESSION_MODELS, useStickToBottom, type ChatPick } from './screens.tsx';
import { checkFiles, upload } from './island/store.ts';
import { applyDelta, feedEntries, jobActive, modeNote, plainText, replayLog, replyOf, type SessionView } from './sessionState.ts';

type Settings = Pick<Session, 'engine' | 'model' | 'effort' | 'mode' | 'repoPath'>;
interface PushCard {
  branch: string;
  sha: string;
  remote: string;
  commits: number;
  stat: string;
}

const NEW_SESSION: Settings = { engine: 'claude', model: 'sonnet', effort: 'high', mode: 'edit', repoPath: '' };
const MODES: [Session['mode'], string][] = [
  ['ask', 'Ask every action'],
  ['edit', 'Edit files, ask for commands'],
  ['plan', 'Plan only'],
];
const icon = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;

function Message({ m }: { m: SessionMessage }) {
  return <div className={`sess-msg sess-${m.role}`}>{m.text}</div>;
}

/** Лист «Пуш»: что и куда уйдёт (R29). Запрос держится, пока раннер не ответит: лист нельзя закрыть, пока он идёт. */
function PushSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const { data: card, error: statError } = useApi<PushCard>(`/sessions/${id}/push/stat`);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  const push = () => {
    if (!card) return;
    setPending(true);
    setError(null);
    api(`/sessions/${id}/push`, { method: 'POST', body: { branch: card.branch, sha: card.sha, remote: card.remote } }).then(
      () => {
        toast(`Pushed ${card.branch}`);
        dialog.current?.close();
      },
      (e: Error) => {
        setError(e.message);
        setPending(false);
      },
    );
  };
  return (
    <dialog ref={dialog} className="sheet sess-push" onClose={onClose} onCancel={(e) => pending && e.preventDefault()} aria-label="Push">
      <div className="stack">
        <span className="group-head">Push this branch</span>
        {!card && !statError && <p className="muted small">Reading the folder…</p>}
        {card && (
          <dl>
            <dt>Branch</dt>
            <dd>
              <code>{card.branch}</code>
            </dd>
            <dt>Remote</dt>
            <dd>
              <code>{card.remote}</code>
            </dd>
            <dt>Commits</dt>
            <dd>{card.commits}</dd>
          </dl>
        )}
        {card?.commits === 0 && <p className="muted small">Nothing to push: this branch has no new commits.</p>}
        {card?.stat && <pre className="stat">{card.stat}</pre>}
        {statError && <p className="error small">{statError}</p>}
        {error && <p className="error small">{error}</p>}
        {pending && <p className="muted small">Pushing. This can take a few minutes.</p>}
        <div className="row">
          <button className="primary" disabled={!card || card.commits === 0 || pending} onClick={push}>
            {pending ? 'Pushing…' : 'Push'}
          </button>
          <button className="secondary" disabled={pending} onClick={() => dialog.current?.close()}>
            Cancel
          </button>
        </div>
      </div>
    </dialog>
  );
}

export function SessionScreen({ id }: { id: string | undefined }) {
  const log = useRef(replayLog()).current;
  const { data: view, setData, error: loadError, reload } = useApi<SessionView>(id ? `/sessions/${id}` : null, log.start);
  const { data: machines, setData: setMachines } = useApi<Machine[]>('/machines');
  const [draft, setDraft] = useState(NEW_SESSION);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pushing, setPushing] = useState(false);
  // поле ввода: в покое — одна строка; при фокусе раскрываются модель и папка. Файлы — черновики до отправки
  const [focused, setFocused] = useState(false);
  const [picker, setPicker] = useState(false);
  const [files, setFiles] = useState<{ key: string; id?: string; name: string; progress: number }[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  useLive((d) => {
    log.push(d); // дельта до первого снимка или во время перезагрузки не теряется
    setData((v) => v && applyDelta(v, d));
    if (d.type === 'machine.updated') setMachines((list) => upsert(list, d.data));
  });

  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => autoGrow(input.current), [text]);

  const job = view?.job?.job ?? null;
  const active = jobActive(job);
  const reply = replyOf(job, view?.approvals ?? [], view?.job?.events);
  const entries = view ? feedEntries(view) : [];
  const messages = view?.messages ?? [];
  // ход работы стоит перед ответом этого запуска
  const cut = job ? messages.findIndex((m) => m.jobId === job.id) : -1;
  const scroll = useStickToBottom<HTMLDivElement>(messages.length + entries.length);

  const settings: Settings = view?.session ?? draft;
  // папку отдаёт сервер только из корней подключённых машин linux; текущую показываем, даже если её машина не в сети
  const roots = [...new Set((machines ?? []).filter((m) => m.online && m.platform === 'linux').flatMap((m) => m.roots))];
  const folders = settings.repoPath && !roots.includes(settings.repoPath) ? [settings.repoPath, ...roots] : roots;
  const note = modeNote(settings.engine, settings.mode, settings.repoPath);

  const change = (patch: Partial<Settings>) => {
    setError(null);
    if (!id) return setDraft((d) => ({ ...d, ...patch }));
    setData((v) => v && { ...v, session: { ...v.session, ...patch } });
    void api(`/sessions/${id}`, { method: 'PATCH', body: patch }).catch((e: Error) => (setError(e.message), reload()));
  };
  const pickModel = (p: ChatPick) => change({ engine: p.engine!, model: p.model!, effort: p.effort! });

  const act = async (work: () => Promise<unknown>, onFail?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
      onFail?.();
    } finally {
      setBusy(false);
      reload(); // на случай, если WebSocket сейчас не на связи
    }
  };
  const uploading = files.some((f) => !f.id);
  const ready = !jobActive(job) && !uploading && (text.trim().length > 0 || files.length > 0);
  const addFiles = (list: File[]) => {
    const why = checkFiles(list);
    if (why) return setError(why);
    for (const f of list) {
      const key = `${f.name}-${Math.random()}`;
      setFiles((x) => [...x, { key, name: f.name, progress: 0 }]);
      upload('session', f, false, (p) => setFiles((x) => x.map((y) => (y.key === key ? { ...y, progress: p } : y))))
        .then((d) => setFiles((x) => x.map((y) => (y.key === key ? { ...y, id: d.id } : y))))
        .catch((e: Error) => (setError(e.message), setFiles((x) => x.filter((y) => y.key !== key))));
    }
  };
  const removeFile = (key: string) => {
    const f = files.find((x) => x.key === key);
    setFiles((x) => x.filter((y) => y.key !== key));
    if (f?.id) void api(`/attachments/${f.id}`, { method: 'DELETE' }).catch(() => {});
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy || !ready) return;
    const t = text.trim() || 'See the attached files.';
    const sent = files;
    const ids = sent.map((f) => f.id!);
    setText('');
    setFiles([]);
    setPicker(false);
    void act(async () => {
      if (id) await api(`/sessions/${id}/messages`, { method: 'POST', body: { text: t, files: ids } });
      else location.hash = `#/s/${(await api<{ session: Session }>('/sessions', { method: 'POST', body: { text: t, files: ids, ...draft } })).session.id}`;
    }, () => (setText(t), setFiles(sent)));
  };
  const modelValue = `${settings.engine}:${settings.model ?? ''}`;
  const modelLabel = (SESSION_MODELS.find(([v]) => v === modelValue)?.[1] ?? modelValue.replace(':', ' ')).replace(/^Claude /, '');
  const effortLabel = EFFORTS.find(([v]) => v === settings.effort)?.[1] ?? settings.effort;
  const open = focused || picker || !!text || files.length > 0;
  // кнопки панели не забирают фокус у поля (iOS не фокусирует кнопки, панель схлопнулась бы под пальцем)
  const keep = { onPointerDown: (e: { preventDefault: () => void }) => e.preventDefault() };

  if (loadError && !view) return <p className="error">{loadError}</p>;
  return (
    <section className="chat sess-chat">
      <header className="chat-head">
        <div className="grow">
          <h1 className="ellipsis">{id ? view?.session.title : 'New session'}</h1>
          {settings.repoPath && <div className="muted small ellipsis">{settings.repoPath}</div>}
        </div>
        {view?.session.repoPath && (
          <button className="small secondary" disabled={active} title={active ? 'Wait for the reply or stop it first' : undefined} onClick={() => setPushing(true)}>
            Push
          </button>
        )}
      </header>
      <div className="messages" ref={scroll.ref} onScroll={scroll.onScroll} tabIndex={0} aria-label="Conversation">
        {!id && <p className="muted center sess-hello">Send a message to start. Pick a folder to work in a project.</p>}
        {(cut < 0 ? messages : messages.slice(0, cut)).map((m) => (
          <Message key={m.id} m={m} />
        ))}
        {entries.length > 0 && (
          <details className="sess-steps" open={active}>
            <summary>{active ? 'Working' : entries.length === 1 ? '1 step' : `${entries.length} steps`}</summary>
            <ol className="feed sess-feed" aria-label="What the model did">
              {entries.map((x) =>
                x.kind === 'event' ? (
                  <FeedRow key={x.item.seq} item={x.item} clean={plainText} />
                ) : (
                  <li key={x.approval.id}>
                    <Pending a={x.approval} agent="Session" focused={false} />
                  </li>
                ),
              )}
            </ol>
          </details>
        )}
        {cut >= 0 &&
          messages.slice(cut).map((m) => (
            <Message key={m.id} m={m} />
          ))}
      </div>
      {reply.text && (
        <div className={`typing sess-state tone-${reply.tone}`} role="status">
          <span className="dot" />
          <span className="grow">{reply.text}</span>
          {(reply.phase === 'interrupted' || reply.phase === 'limit') && (
            <button className="small secondary" disabled={busy} onClick={() => void act(() => api(`/sessions/${id}/retry`, { method: 'POST' }))}>
              Retry
            </button>
          )}
        </div>
      )}
      {error && <p className="error small">{error}</p>}
      <form
        className="sess-composer"
        data-open={open || undefined}
        onSubmit={submit}
        onFocus={() => setFocused(true)}
        onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setFocused(false)}
      >
        {files.length > 0 && (
          <ul className="sess-files" aria-label="Attached files">
            {files.map((f) => (
              <li key={f.key} className={f.id ? '' : 'loading'} style={{ '--p': f.progress } as CSSProperties}>
                <span className="ellipsis">{f.name}</span>
                <button type="button" className="sess-file-x" aria-label={`Remove ${f.name}`} {...keep} onClick={() => removeFile(f.key)}>
                  <svg {...icon} width={14} height={14}>
                    <path d="M6 6l12 12M18 6 6 18" />
                  </svg>
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="sess-row">
          <button type="button" className="sess-plus" aria-label="Attach files" title="Attach files" {...keep} onClick={() => fileInput.current?.click()}>
            <svg {...icon}>
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => (addFiles([...(e.target.files ?? [])]), (e.target.value = ''))} />
          <textarea
            rows={1}
            ref={input}
            value={text}
            placeholder="Message"
            aria-label="Message"
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => e.clipboardData.files.length > 0 && (e.preventDefault(), addFiles([...e.clipboardData.files]))}
            onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), e.currentTarget.form?.requestSubmit())}
          />
          {active ? (
            <button type="button" className="sess-send secondary" disabled={busy} aria-label="Stop" title="Stop" {...keep} onClick={() => void act(() => api(`/sessions/${id}/stop`, { method: 'POST' }))}>
              <svg {...icon}>
                <rect x="7" y="7" width="10" height="10" rx="1.5" />
              </svg>
            </button>
          ) : (
            <button type="submit" className="sess-send" disabled={busy || !ready} aria-label="Send" title="Send" {...keep}>
              <svg {...icon}>
                <path d="M12 19V5M6 11l6-6 6 6" />
              </svg>
            </button>
          )}
        </div>
        <div className="sess-extra" aria-hidden={!open}>
          <div className="sess-opts">
            <button type="button" className="sess-chip" aria-expanded={picker} aria-label="Model and effort" tabIndex={open ? 0 : -1} {...keep} onClick={() => setPicker((p) => !p)}>
              {modelLabel} · {effortLabel}
              <svg {...icon} width={14} height={14}>
                <path d="m7 10 5 5 5-5" />
              </svg>
            </button>
            {/* подпись — мелкая плашка, сам список прозрачный поверх: у него 16 px, иначе iOS приближает экран */}
            <label className="sess-chip" data-disabled={active || undefined}>
              <span className="ellipsis">{settings.repoPath ? settings.repoPath.split('/').filter(Boolean).at(-1) : 'No folder'}</span>
              <select tabIndex={open ? 0 : -1} value={settings.repoPath} disabled={active} onChange={(e) => change({ repoPath: e.target.value })} aria-label="Project folder" title={active ? 'Change the folder after the reply ends' : 'Project folder on the server'}>
                <option value="">No folder</option>
                {folders.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            {settings.repoPath && (
              <label className="sess-chip">
                <span className="ellipsis">{MODES.find(([m]) => m === settings.mode)?.[1]}</span>
                <select tabIndex={open ? 0 : -1} value={settings.mode} onChange={(e) => change({ mode: e.target.value as Session['mode'] })} aria-label="Approval mode">
                  {MODES.map(([m, label]) => (
                    <option key={m} value={m}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {note && <span className="sess-note">{note}</span>}
          </div>
        </div>
        {picker && (
          <div className="sess-picker" role="dialog" aria-label="Model and effort" {...keep}>
            <div className="sess-picker-list" role="radiogroup" aria-label="Model">
              {SESSION_MODELS.map(([v, label]) => (
                <button key={v} type="button" role="radio" aria-checked={v === modelValue} onClick={() => { const [engine, model] = v.split(':'); pickModel({ engine: engine!, model: model!, effort: settings.effort }); }}>
                  {label}
                </button>
              ))}
            </div>
            <div className="sess-picker-effort" role="radiogroup" aria-label="Effort">
              {EFFORTS.slice(1).map(([v, label]) => (
                <button key={v} type="button" role="radio" aria-checked={v === settings.effort} onClick={() => pickModel({ engine: settings.engine, model: settings.model, effort: v })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
      </form>
      {picker && <button type="button" className="sess-picker-scrim" aria-label="Close" onClick={() => setPicker(false)} />}
      {pushing && id && <PushSheet id={id} onClose={() => setPushing(false)} />}
    </section>
  );
}
