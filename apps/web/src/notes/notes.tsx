// Life → Notes (5.4): заметки vault как в Notion, файл остаётся тем же markdown. Ленивый чанк (бюджет 4.7).
// Экран: поиск, New note, Today's note, Recent, дерево. Заметка: свойства, редактор, Backlinks/Outgoing/Outline,
// автосохранение с ifHash, черновик в IndexedDB, слияние с правками извне, переименование с обновлением ссылок.
import { redo, undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { noteName, resolveLink, type LinkTarget } from '@kityz/core';
import { bodyOf, deleteProp, mergeProps, readProps, setProp, type PropValue } from '@kityz/core/frontmatter';
import { api, useApi, useLive, useReconnect, type ApiError } from '../api.ts';
import { LifeSwitch } from '../life.tsx';
import { blockAt, deleteBlock, duplicateBlock, moveBlock, turnInto, type Block, type TurnInto } from './blocks.ts';
import { dropDraft, getDraft, putDraft, type Draft } from './drafts.ts';
import { history, ownNote, type HistoryNote } from './history.ts';
import { commands, createEditor, replaceDoc, type EditorHost } from './editor.ts';
import { merge3, resolve, restoreEol, type Choice, type Merged } from './merge.ts';
import { refresh } from './preview.ts';
import './notes.css';

interface Config {
  vaultName: string;
  /** VAULT_MODE (5.8): readonly — заметки только для чтения. */
  mode?: string;
  newFolder: string;
  templates: string;
  values: { type: string[]; area: string[] };
  maxWriteKb: number;
}
interface VaultFile {
  path: string;
  hash: string;
  size: number;
  binary: boolean;
  content: string | null;
  rawUrl?: string;
}
interface Entry {
  name: string;
  path: string;
  type: 'dir' | 'file';
}
interface LinkRow {
  from: string;
  toName: string;
  heading: string | null;
  block: string | null;
  embed: boolean;
  line: number;
  context: string;
  path?: string | null;
}

const enc = encodeURIComponent;
const norm = (t: string) => t.replace(/\r\n?/g, '\n');
const href = (p: string) => `#/notes/${enc(p)}`;
const go = (p: string) => void (location.hash = href(p));
const folderOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const obsidianUrl = (vault: string, p: string) => `obsidian://open?vault=${enc(vault)}&file=${enc(p.replace(/\.md$/i, ''))}`;
const isImage = (p: string) => /\.(png|jpe?g|gif|webp)$/i.test(p);
const MAX_WRITE = 512 * 1024;

/** Сообщение для следующего экрана (после переименования или удаления экран сменился). */
let flash: { text: string; action?: { label: string; run: () => Promise<void> } } | null = null;

function useToast() {
  const [toast, setToast] = useState<{ text: string; action?: { label: string; run: () => Promise<void> } } | null>(() => {
    const f = flash;
    flash = null;
    return f;
  });
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.action ? 8000 : 4000);
    return () => clearTimeout(t);
  }, [toast]);
  const node = toast && (
    <div className="toast notes-toast" role="status">
      <span>{toast.text}</span>
      {toast.action && (
        <button className="link" onClick={() => void toast.action!.run().then(() => setToast(null), (e: Error) => setToast({ text: e.message }))}>
          {toast.action.label}
        </button>
      )}
    </div>
  );
  return { show: setToast, node };
}

/** Создать заметку по имени (неразрешённая ссылка, быстрый переход): уже есть — открыть её. */
async function createNote(title: string, folder?: string, template?: string): Promise<string> {
  try {
    const r = await api<{ path: string }>('/vault/new', { method: 'POST', body: { title, ...(folder !== undefined && { folder }), ...(template && { template }) } });
    return r.path;
  } catch (e) {
    const existing = (e as ApiError).data?.existing;
    if (typeof existing === 'string') return existing;
    throw e;
  }
}

export function Notes({ id }: { id?: string | undefined }) {
  if (!id) return <NotesHome />;
  // путь заметки всегда с расширением, поэтому «history» ни с чем не путается
  if (id === 'history') return <NotesHistory />;
  let path = id;
  try {
    path = decodeURIComponent(id);
  } catch {}
  return <NoteView key={path} path={path} />;
}

// ---------------- экран Notes ----------------

function NotesHome() {
  const cfg = useApi<Config>('/vault/config');
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const toast = useToast();
  if (cfg.error)
    return (
      <section className="notes-home">
        <LifeSwitch at="notes" />
        <h1>Notes</h1>
        <p className="muted">{cfg.error}</p>
      </section>
    );
  return (
    <section className="notes-home">
      <LifeSwitch at="notes" />
      <div className="notes-head">
        <h1>Notes</h1>
        <button className="primary" onClick={() => setCreating(true)}>
          New note
        </button>
      </div>
      <input className="notes-search" type="search" placeholder="Search notes" aria-label="Search notes" value={q} onChange={(e) => setQ(e.target.value)} />
      {q.trim().length > 1 ? (
        <SearchResults q={q.trim()} />
      ) : (
        <>
          <button className="notes-daily" onClick={() => void api<{ path: string }>('/vault/daily', { method: 'POST', body: { date: today() } }).then((r) => go(r.path), (e: Error) => toast.show({ text: e.message }))}>
            Today’s note <span className="muted small">{today()}</span>
          </button>
          <Recent />
          <h2 className="notes-sub">Folders</h2>
          <Folder dir="" depth={0} open />
        </>
      )}
      {creating && cfg.data && <NewNote cfg={cfg.data} onClose={() => setCreating(false)} />}
      {toast.node}
    </section>
  );
}

/** Подсветка слов запроса в сниппете — разметкой React, без HTML. */
function Marked({ text, q }: { text: string; q: string }) {
  const terms = q.split(/\s+/).filter((t) => t.length > 1).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!terms.length) return <>{text}</>;
  return <>{text.split(new RegExp(`(${terms.join('|')})`, 'gi')).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part))}</>;
}

function SearchResults({ q }: { q: string }) {
  const [deferred, setDeferred] = useState(q);
  useEffect(() => {
    const t = setTimeout(() => setDeferred(q), 200);
    return () => clearTimeout(t);
  }, [q]);
  const { data, error } = useApi<{ path: string; title: string; snippet: string }[]>(`/vault/search?q=${enc(deferred)}`);
  if (error) return <p className="muted">{error}</p>;
  if (!data) return <p className="muted">Searching…</p>;
  if (!data.length) return <p className="muted">No notes match “{deferred}”.</p>;
  return (
    <ul className="notes-list">
      {data.map((r) => (
        <li key={r.path}>
          <a href={href(r.path)}>
            <span className="notes-title">{r.title}</span>
            <span className="muted small ellipsis">{folderOf(r.path)}</span>
            {r.snippet && (
              <span className="notes-snippet">
                <Marked text={r.snippet} q={deferred} />
              </span>
            )}
          </a>
        </li>
      ))}
    </ul>
  );
}

function Recent() {
  const { data } = useApi<{ path: string; mtime: string }[]>('/vault/recent?limit=50');
  if (!data?.length) return null;
  return (
    <>
      <div className="row notes-sub-row">
        <h2 className="notes-sub grow">Recent</h2>
        <a className="link small" href="#/notes/history">
          All notes →
        </a>
      </div>
      <NoteList notes={data.filter((r) => ownNote(r.path)).slice(0, 8)} />
    </>
  );
}

function NoteList({ notes }: { notes: readonly HistoryNote[] }) {
  return (
    <ul className="notes-list">
      {notes.map((r) => (
        <li key={r.path}>
          <a href={href(r.path)}>
            <span className="notes-title">{noteName(r.path)}</span>
            <span className="muted small ellipsis">
              {folderOf(r.path) || 'vault'}
              {r.mtime && ` · ${new Date(r.mtime).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`}
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

const PAGE = 60;
/** Все заметки по времени последнего изменения: Today, Yesterday, This week, месяцы. */
function NotesHistory() {
  const { data, error } = useApi<HistoryNote[]>('/vault/names');
  const [q, setQ] = useState('');
  const [system, setSystem] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const { total, groups } = useMemo(() => history(data ?? [], { query: q, system, limit }), [data, q, system, limit]);
  return (
    <section className="notes-home">
      <div className="notes-head">
        <h1>All notes</h1>
      </div>
      <input className="notes-search" type="search" placeholder="Filter by name or folder" aria-label="Filter notes" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="row small">
        <span className="grow muted">{data ? `${total} notes, last changed first` : 'Loading…'}</span>
        <label className="row">
          <input type="checkbox" checked={system} onChange={(e) => setSystem(e.target.checked)} /> agent logs and system notes
        </label>
      </div>
      {error && <p className="muted">{error}</p>}
      {groups.map(([period, notes]) => (
        <div key={period}>
          <h2 className="notes-sub">{period}</h2>
          <NoteList notes={notes} />
        </div>
      ))}
      {total > limit && (
        <button className="secondary" onClick={() => setLimit(limit + PAGE)}>
          Show more ({total - limit})
        </button>
      )}
    </section>
  );
}

const COLLAPSED = new Set(['_System', 'Archive']);
function Folder({ dir, depth, open: initial }: { dir: string; depth: number; open: boolean }) {
  const [open, setOpen] = useState(initial);
  const { data } = useApi<Entry[]>(open ? `/vault/tree?dir=${enc(dir)}` : null);
  const list = depth === 0 ? data : data;
  if (!open || !list) return null;
  return (
    <ul className={depth ? 'tree tree-sub' : 'tree'}>
      {list.map((e) =>
        e.type === 'dir' ? (
          <TreeDir key={e.path} e={e} depth={depth} />
        ) : (
          <li key={e.path}>
            <a href={href(e.path)} className={/\.md$/i.test(e.name) ? '' : 'muted'}>
              {/\.md$/i.test(e.name) ? e.name.slice(0, -3) : e.name}
            </a>
          </li>
        ),
      )}
    </ul>
  );
}
function TreeDir({ e, depth }: { e: Entry; depth: number }) {
  const [open, setOpen] = useState(depth === 0 && !COLLAPSED.has(e.name));
  return (
    <li>
      <button className="tree-dir" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> {e.name}
      </button>
      {open && <Folder dir={e.path} depth={depth + 1} open />}
    </li>
  );
}

function NewNote({ cfg, onClose, initial = '' }: { cfg: Config; onClose: () => void; initial?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(initial);
  const [template, setTemplate] = useState('');
  const [exists, setExists] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const templates = useApi<{ path: string; name: string }[]>('/vault/templates').data ?? [];
  useEffect(() => ref.current?.showModal(), []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const r = await api<{ path: string }>('/vault/new', { method: 'POST', body: { title, ...(template && { template }) } });
      onClose();
      go(r.path);
    } catch (err) {
      const x = err as ApiError;
      if (typeof x.data?.existing === 'string') setExists(x.data.existing);
      else setError(x.message);
    }
  };
  return (
    <dialog ref={ref} className="sheet" onClose={onClose}>
      <form className="stack" onSubmit={(e) => void submit(e)}>
        <h2>New note</h2>
        <label className="stack-tight">
          <span className="muted small">Name — the note goes to {cfg.newFolder || 'the vault root'}</span>
          <input value={title} onChange={(e) => (setTitle(e.target.value), setExists(null))} autoFocus required maxLength={200} />
        </label>
        {templates.length > 0 && (
          <label className="stack-tight">
            <span className="muted small">Template</span>
            <select value={template} onChange={(e) => setTemplate(e.target.value)}>
              <option value="">Blank note</option>
              {templates.map((t) => (
                <option key={t.path} value={t.path}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {exists && (
          <p className="notes-banner">
            Note exists — open it?{' '}
            <button type="button" className="link" onClick={() => (onClose(), go(exists))}>
              Open {noteName(exists)}
            </button>
          </p>
        )}
        {error && <p className="bad small">{error}</p>}
        <div className="row-end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!title.trim()}>
            Create
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** Быстрый переход ⌘O: заметка по имени или alias; нет — создать. */
export function Switcher({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const names = useApi<LinkTarget[]>('/vault/names').data ?? [];
  useEffect(() => ref.current?.showModal(), []);
  const hits = useMemo(() => {
    const s = q.trim().toLowerCase();
    const rows = names
      .filter((f) => /\.md$/i.test(f.path))
      .flatMap((f) => [{ path: f.path, label: noteName(f.path), alias: null as string | null }, ...(f.aliases ?? []).map((a) => ({ path: f.path, label: a, alias: noteName(f.path) }))]);
    if (!s) return rows.slice(0, 12);
    const score = (l: string) => (l.toLowerCase().startsWith(s) ? 0 : l.toLowerCase().includes(s) ? 1 : 2);
    return rows.filter((r) => score(r.label) < 2).sort((a, b) => score(a.label) - score(b.label) || a.label.localeCompare(b.label)).slice(0, 12);
  }, [names, q]);
  const exact = hits.some((h) => h.label.toLowerCase() === q.trim().toLowerCase());
  const open = (p: string) => (onClose(), go(p));
  const create = () => void createNote(q.trim()).then(open);
  return (
    <dialog ref={ref} className="sheet switcher" onClose={onClose} aria-label="Open note">
      <input
        value={q}
        autoFocus
        placeholder="Open note by name or alias"
        aria-label="Note name"
        onChange={(e) => (setQ(e.target.value), setI(0))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') (e.preventDefault(), setI(Math.min(i + 1, hits.length - (exact || !q.trim() ? 1 : 0))));
          if (e.key === 'ArrowUp') (e.preventDefault(), setI(Math.max(i - 1, 0)));
          if (e.key === 'Enter') {
            e.preventDefault();
            if (hits[i]) open(hits[i]!.path);
            else if (q.trim()) create();
          }
        }}
      />
      <ul className="notes-list">
        {hits.map((h, j) => (
          <li key={`${h.path}|${h.label}`}>
            <button className={j === i ? 'on' : ''} onClick={() => open(h.path)}>
              <span className="notes-title">{h.label}</span>
              <span className="muted small ellipsis">{h.alias ? `→ ${h.alias}` : folderOf(h.path)}</span>
            </button>
          </li>
        ))}
        {q.trim() && !exact && (
          <li>
            <button className={i === hits.length ? 'on' : ''} onClick={create}>
              Create “{q.trim()}”
            </button>
          </li>
        )}
      </ul>
    </dialog>
  );
}

// ---------------- заметка ----------------

type Loaded = { kind: 'text'; text: string; raw: string; hash: string; size: number } | { kind: 'file'; rawUrl: string | null; size: number } | { kind: 'error'; message: string; status?: number | undefined };

function NoteView({ path }: { path: string }) {
  const [file, setFile] = useState<Loaded | null>(null);
  const cfg = useApi<Config>('/vault/config').data;
  useEffect(() => {
    api<VaultFile>(`/vault/file?path=${enc(path)}`).then(
      (f) => setFile(f.binary || f.content === null || !/\.(md|txt)$/i.test(path) ? { kind: 'file', rawUrl: f.rawUrl ?? null, size: f.size } : { kind: 'text', text: norm(f.content), raw: f.content, hash: f.hash, size: f.size }),
      (e: ApiError) => setFile({ kind: 'error', message: e.message, status: e.status }),
    );
  }, [path]);
  const head = (
    <header className="note-head">
      <div className="grow">
        <h1 className="note-title">{noteName(path).replace(/\.md$/i, '')}</h1>
        <p className="muted small ellipsis">{folderOf(path) || 'vault'}</p>
      </div>
    </header>
  );
  if (!file) return <p className="muted center">Loading…</p>;
  if (file.kind === 'text') return <TextNote path={path} initial={file} cfg={cfg} />;
  const open = cfg && (
    <a className="button-like" href={obsidianUrl(cfg.vaultName, path)}>
      Open in Obsidian
    </a>
  );
  return (
    <section className="note">
      {head}
      {file.kind === 'error' ? (
        <p className="notes-banner">{file.status === 413 ? 'This note is larger than 1 MB — open it in Obsidian.' : file.message}</p>
      ) : file.rawUrl && isImage(path) ? (
        <img className="note-image" src={`/api${file.rawUrl}`} alt={noteName(path)} />
      ) : (
        <p className="notes-banner">This file can’t be edited here.</p>
      )}
      {/^Home & Admin\//.test(path) && /\.(pdf|docx|png|jpe?g|webp)$/i.test(path) && (
        <button onClick={() => void api('/legal/review', { method: 'POST', body: { path } }).then(() => (location.hash = '#/chat/legal'), (e: Error) => alert(e.message))}>Review with Legal</button>
      )}
      {open}
    </section>
  );
}

type Status = 'saved' | 'saving' | 'offline' | 'conflict' | 'error' | 'readonly';
const STATUS: Record<Status, string> = { saved: 'Saved', saving: 'Saving…', offline: 'Offline — saved on this device', conflict: 'Resolve conflict to save', error: 'Not saved', readonly: 'Read-only' };

function TextNote({ path, initial, cfg }: { path: string; initial: { text: string; raw: string; hash: string; size: number }; cfg: Config | null }) {
  const parent = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  /** Последняя версия с диска: text — с `
` (как в редакторе), raw — как на диске (окончания строк). */
  const base = useRef({ text: initial.text, raw: initial.raw, hash: initial.hash });
  const own = useRef(new Set([initial.hash]));
  const names = useRef<LinkTarget[]>([]);
  const flags = useRef({ saving: false, conflict: false, gone: false, renaming: false });
  const timer = useRef(0);
  const draftTimer = useRef(0);
  const vaultReadOnly = cfg?.mode === 'readonly';
  const readOnly = initial.size > MAX_WRITE || vaultReadOnly;
  const [doc, setDoc] = useState(initial.text);
  const [status, setStatus] = useState<Status>(readOnly ? 'readonly' : 'saved');
  useEffect(() => void (readOnly && setStatus('readonly')), [readOnly]);
  const [conflict, setConflict] = useState<{ merged: Merged; theirs: { text: string; raw: string; hash: string } } | null>(null);
  const [gone, setGone] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [ui, setUi] = useState<{ focused: boolean; bar: { x: number; y: number } | null }>({ focused: false, bar: null });
  const [menu, setMenu] = useState<{ b: Block; rect: DOMRect } | null>(null);
  const [picker, setPicker] = useState<number | null>(null);
  const [dialog, setDialog] = useState<'rename' | 'delete' | 'links' | null>(null);
  const [linksVersion, setLinksVersion] = useState(0);
  const toast = useToast();

  const text = () => view.current?.state.doc.toString() ?? base.current.text;

  const save = useCallback(async (): Promise<void> => {
    const v = view.current;
    const f = flags.current;
    if (!v || readOnly || f.conflict || f.gone || f.saving) return;
    clearTimeout(timer.current);
    const t = v.state.doc.toString();
    if (t === base.current.text) {
      setStatus('saved');
      void dropDraft(path);
      return;
    }
    f.saving = true;
    setStatus('saving');
    try {
      const content = restoreEol(base.current.raw, t);
      const r = await api<{ hash: string }>('/vault/file', { method: 'PUT', body: { path, content, ifHash: base.current.hash } });
      own.current.add(r.hash);
      base.current = { text: t, raw: content, hash: r.hash };
      setLinksVersion((n) => n + 1);
      if (v.state.doc.toString() === t) {
        setStatus('saved');
        void dropDraft(path);
      } else timer.current = window.setTimeout(() => void save(), 1500);
    } catch (e) {
      const x = e as ApiError;
      if (x.status === 409 && typeof x.data?.currentContent === 'string') theirs(x.data.currentContent, String(x.data.currentHash));
      else if (x.status === 404) (flags.current.gone = true), setGone(true);
      else if (!x.status) setStatus('offline');
      else (setStatus('error'), toast.show({ text: x.message }));
    } finally {
      f.saving = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, readOnly]);

  /** Новая версия с диска: тихо, слиянием или экраном слияния (§5). */
  function theirs(raw: string, hash: string) {
    const v = view.current;
    if (!v) return;
    const t = norm(raw);
    const mine = v.state.doc.toString();
    const b = base.current;
    if (mine === b.text) {
      replaceDoc(v, t, 'input.external');
      base.current = { text: t, raw, hash };
      setStatus('saved');
      return;
    }
    if (t === b.text) {
      base.current = { text: t, raw, hash };
      void save();
      return;
    }
    const m = merge3(b.text, mine, t);
    if (m.clean) {
      replaceDoc(v, m.text, 'input.merge');
      base.current = { text: t, raw, hash };
      toast.show({ text: m.keyConflicts.length ? `Merged changes from Obsidian (kept yours for ${m.keyConflicts.join(', ')})` : 'Merged changes from Obsidian' });
      void save();
    } else {
      flags.current.conflict = true;
      setConflict({ merged: m, theirs: { text: t, raw, hash } });
      setStatus('conflict');
    }
  }

  const loadNames = useCallback(() => {
    void api<LinkTarget[]>('/vault/names').then((n) => {
      names.current = n;
      view.current?.dispatch({ effects: refresh.of(null) });
    });
  }, []);

  const host = useRef<EditorHost>(null!);
  const urls = useRef(new Map<string, { url: string; at: number }>());
  host.current ??= {
    from: path,
    names: () => names.current,
    resolve: (name) => resolveLink(name, path, names.current),
    open: go,
    create: (name) => void createNote(name).then(go, (e: Error) => toast.show({ text: e.message })),
    rawUrl: async (p) => {
      const c = urls.current.get(p);
      if (c && Date.now() - c.at < 4 * 60_000) return c.url;
      try {
        const f = await api<VaultFile>(`/vault/file?path=${enc(p)}`);
        if (!f.rawUrl) return null;
        urls.current.set(p, { url: `/api${f.rawUrl}`, at: Date.now() });
        return `/api${f.rawUrl}`;
      } catch {
        return null;
      }
    },
    peek: (p) =>
      api<VaultFile>(`/vault/file?path=${enc(p)}`).then(
        (f) => bodyOf(f.content ?? '').split('\n').filter((l) => l.trim()).slice(0, 6).join('\n'),
        () => null,
      ),
    read: (p) => api<VaultFile>(`/vault/file?path=${enc(p)}`).then((f) => f.content, () => null),
    openUrl: (u) => {
      if (/^obsidian:/i.test(u)) location.href = u;
      else window.open(u, '_blank', 'noopener,noreferrer');
    },
    pickTemplate: (at) => setPicker(at),
    blockMenu: (b, rect) => setMenu({ b, rect }),
  };

  useEffect(() => {
    const v = createEditor({
      parent: parent.current!,
      doc: initial.text,
      readOnly,
      host: host.current,
      onUpdate: (u) => {
        if (u.docChanged) {
          const t = u.state.doc.toString();
          setDoc(t);
          if (!readOnly && t !== base.current.text) {
            if (!flags.current.conflict && !flags.current.gone) setStatus('saving');
            clearTimeout(timer.current);
            timer.current = window.setTimeout(() => void save(), 1500);
            clearTimeout(draftTimer.current);
            draftTimer.current = window.setTimeout(() => void putDraft({ path, baseHash: base.current.hash, baseText: base.current.text, text: t, at: Date.now() }), 400);
          }
        }
        if (u.docChanged || u.selectionSet || u.focusChanged || u.geometryChanged) {
          const sel = u.state.selection.main;
          let bar: { x: number; y: number } | null = null;
          if (u.view.hasFocus && !sel.empty) {
            const a = u.view.coordsAtPos(sel.from), b = u.view.coordsAtPos(sel.to);
            if (a && b) bar = { x: Math.max(120, Math.min(innerWidth - 120, (a.left + b.right) / 2)), y: Math.max(8, Math.min(a.top, b.top) - 52) };
          }
          setUi((p) => (p.focused === u.view.hasFocus && p.bar?.x === bar?.x && p.bar?.y === bar?.y ? p : { focused: u.view.hasFocus, bar }));
        }
      },
    });
    view.current = v;
    loadNames();
    void getDraft(path).then((d) => d && d.text !== initial.text && setDraft(d));
    const flush = () => void save();
    const hidden = () => document.visibilityState === 'hidden' && flush();
    addEventListener('pagehide', flush);
    addEventListener('online', flush);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      removeEventListener('pagehide', flush);
      removeEventListener('online', flush);
      document.removeEventListener('visibilitychange', hidden);
      void save(); // уход со страницы: текст читается синхронно, запрос уходит до destroy
      clearTimeout(timer.current);
      v.destroy();
      view.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useReconnect(() => {
    if (status === 'offline') void save();
  });

  useLive((d) => {
    if (d.type !== 'vault.changed') return;
    if (d.data.path !== path) {
      if (d.data.hash === null || !names.current.some((f) => f.path === d.data.path)) loadNames();
      setLinksVersion((n) => n + 1);
      return;
    }
    if (d.data.hash === null) {
      if (!flags.current.renaming) (flags.current.gone = true), setGone(true);
      return;
    }
    if (own.current.has(d.data.hash) || d.data.hash === base.current.hash) return;
    void api<VaultFile>(`/vault/file?path=${enc(path)}`).then((f) => f.content !== null && f.hash !== base.current.hash && theirs(f.content, f.hash));
  });

  const restoreDraft = (d: Draft) => {
    setDraft(null);
    const v = view.current!;
    if (d.baseHash === base.current.hash) return replaceDoc(v, d.text, 'input.restore');
    const m = merge3(norm(d.baseText), norm(d.text), base.current.text);
    if (m.clean) replaceDoc(v, m.text, 'input.restore');
    else (flags.current.conflict = true), setConflict({ merged: m, theirs: { ...base.current } }), setStatus('conflict');
  };

  const finishMerge = (result: string) => {
    const c = conflict!;
    replaceDoc(view.current!, result, 'input.merge');
    base.current = c.theirs;
    flags.current.conflict = false;
    setConflict(null);
    void save();
  };

  const props = readProps(doc);
  const setText = (next: string) => view.current && replaceDoc(view.current, next, 'input.props');

  const insertTemplate = async (tpl: string) => {
    const at = picker ?? view.current!.state.selection.main.head;
    setPicker(null);
    const r = await api<{ text: string }>(`/vault/template?path=${enc(tpl)}&title=${enc(noteName(path))}`);
    const v = view.current!;
    const cur = v.state.doc.toString();
    const tp = readProps(r.text);
    const merged = tp.status === 'ok' ? mergeProps(cur, Object.fromEntries(tp.props.map((p) => [p.key, p.value]))) : cur;
    let a = 0;
    while (a < cur.length && cur[a] === merged[a]) a++;
    let b = 0;
    while (b < cur.length - a && cur[cur.length - 1 - b] === merged[merged.length - 1 - b]) b++;
    const fmTo = cur.length - b;
    const body = bodyOf(norm(r.text));
    v.dispatch({ changes: [...(merged !== cur ? [{ from: a, to: fmTo, insert: merged.slice(a, merged.length - b) }] : []), { from: Math.max(at, merged !== cur ? fmTo : 0), insert: body }], userEvent: 'input.template' });
    v.focus();
  };

  const blockAction = (fn: (s: EditorView['state'], b: Block) => Parameters<EditorView['dispatch']>[0] | null) => {
    const v = view.current!;
    const b = menu!.b;
    setMenu(null);
    const spec = fn(v.state, b);
    if (spec) v.dispatch(spec);
    v.focus();
  };

  const system = path.startsWith('_System/');
  const open = cfg && (
    <a className="button-like" href={obsidianUrl(cfg.vaultName, path)}>
      Open in Obsidian
    </a>
  );

  return (
    <section className="note">
      <header className="note-head">
        <div className="grow">
          <h1 className="note-title">{noteName(path).replace(/\.md$/i, '')}</h1>
          <p className="muted small ellipsis">
            {folderOf(path) || 'vault'} · <span className={`note-status s-${status}`}>{STATUS[status]}</span>
          </p>
        </div>
        <button className="note-links-btn" onClick={() => setDialog('links')}>
          Links
        </button>
        <NoteMenu
          onRename={() => setDialog('rename')}
          onDelete={() => setDialog('delete')}
          onTemplate={() => setPicker(view.current?.state.selection.main.head ?? 0)}
          open={open}
          readOnly={readOnly}
        />
      </header>

      {system && <p className="notes-banner">System file used by Obsidian — templates and settings live here.</p>}
      {readOnly && <p className="notes-banner">{vaultReadOnly ? 'The vault is read-only right now (VAULT_MODE=readonly).' : 'This note is larger than 512 KB — read-only here.'} {open}</p>}
      {draft && (
        <p className="notes-banner">
          Restore unsaved changes from {new Date(draft.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}?{' '}
          <button className="link" onClick={() => restoreDraft(draft)}>
            Restore
          </button>{' '}
          <button className="link" onClick={() => (setDraft(null), void dropDraft(path))}>
            Discard
          </button>
        </p>
      )}
      {gone && (
        <p className="notes-banner bad">
          This note was moved or deleted.{' '}
          <button
            className="link"
            onClick={() =>
              void api<{ hash: string }>('/vault/file', { method: 'POST', body: { path, content: restoreEol(base.current.raw, text()) } }).then(
                (r) => ((base.current = { text: text(), raw: restoreEol(base.current.raw, text()), hash: r.hash }), own.current.add(r.hash), (flags.current.gone = false), setGone(false), setStatus('saved'), void dropDraft(path)),
                (e: Error) => toast.show({ text: e.message }),
              )
            }
          >
            Save as new note
          </button>{' '}
          <button className="link" onClick={() => (void dropDraft(path), (location.hash = '#/notes'))}>
            Discard
          </button>
        </p>
      )}
      {conflict && <MergeScreen merged={conflict.merged} onDone={finishMerge} />}

      <div className="note-body">
        <div className="note-main">
          {props.status === 'broken' ? (
            <p className="notes-banner">Properties can’t be parsed — edit as text.</p>
          ) : (
            !readOnly && <Properties props={props.status === 'ok' ? props.props : []} values={cfg?.values ?? { type: [], area: [] }} text={doc} onChange={setText} />
          )}
          <div ref={parent} className="note-editor" hidden={!!conflict} />
        </div>
        <aside className="note-side">
          <LinksPanel path={path} doc={doc} version={linksVersion} view={view} />
        </aside>
      </div>

      {dialog === 'links' && (
        <Sheet onClose={() => setDialog(null)} label="Links">
          <LinksPanel path={path} doc={doc} version={linksVersion} view={view} onPick={() => setDialog(null)} />
        </Sheet>
      )}
      {dialog === 'rename' && (
        <RenameDialog
          path={path}
          onClose={() => setDialog(null)}
          before={async () => {
            await save();
            flags.current.renaming = true;
            return base.current.hash;
          }}
          after={() => (flags.current.renaming = false)}
        />
      )}
      {dialog === 'delete' && (
        <ConfirmDelete
          path={path}
          onClose={() => setDialog(null)}
          run={async () => {
            await save();
            const content = restoreEol(base.current.raw, text());
            flags.current.renaming = true;
            await api('/vault/trash', { method: 'POST', body: { path, ifHash: base.current.hash } });
            await dropDraft(path);
            flash = { text: `Moved “${noteName(path)}” to trash`, action: { label: 'Undo', run: () => api('/vault/file', { method: 'POST', body: { path, content } }).then(() => go(path)) } };
            location.hash = '#/notes';
          }}
        />
      )}
      {picker !== null && <TemplatePicker onPick={(t) => void insertTemplate(t).catch((e: Error) => toast.show({ text: e.message }))} onClose={() => setPicker(null)} />}
      {menu && (
        <BlockMenu
          rect={menu.rect}
          onClose={() => setMenu(null)}
          onTurn={(k) => blockAction((s, b) => turnInto(s, b, k))}
          onDuplicate={() => blockAction(duplicateBlock)}
          onDelete={() => blockAction(deleteBlock)}
          onUp={() => blockAction((s, b) => (b.first > 1 ? moveBlock(s, b, blockAt(s, prevNonBlank(s, b.first)).first) : null))}
          onDown={() => blockAction((s, b) => (b.last < s.doc.lines ? moveBlock(s, b, blockAt(s, nextNonBlank(s, b.last)).last + 1) : null))}
        />
      )}
      {ui.bar && !readOnly && <SelectionBar at={ui.bar} view={view} />}
      {ui.focused && !readOnly && <KeyBar view={view} onTemplate={() => setPicker(view.current?.state.selection.main.head ?? 0)} />}
      {toast.node}
    </section>
  );
}

const prevNonBlank = (s: EditorView['state'], n: number) => {
  let i = n - 1;
  while (i > 1 && !s.doc.line(i).text.trim()) i--;
  return Math.max(1, i);
};
const nextNonBlank = (s: EditorView['state'], n: number) => {
  let i = n + 1;
  while (i < s.doc.lines && !s.doc.line(i).text.trim()) i++;
  return Math.min(s.doc.lines, i);
};

function NoteMenu({ onRename, onDelete, onTemplate, open, readOnly }: { onRename: () => void; onDelete: () => void; onTemplate: () => void; open: ReactNode; readOnly: boolean }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="note-menu">
      <button className="icon-btn" aria-label="Note menu" aria-expanded={shown} onClick={() => setShown(!shown)}>
        ⋯
      </button>
      {shown && (
        <div className="popover" role="menu" onClick={() => setShown(false)}>
          {!readOnly && (
            <>
              <button role="menuitem" onClick={onTemplate}>
                Insert template
              </button>
              <button role="menuitem" onClick={onRename}>
                Rename or move
              </button>
              <button role="menuitem" className="bad" onClick={onDelete}>
                Delete
              </button>
            </>
          )}
          {open}
        </div>
      )}
    </div>
  );
}

function Sheet({ children, onClose, label }: { children: ReactNode; onClose: () => void; label: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className="sheet" onClose={onClose} aria-label={label}>
      {children}
      <div className="row-end">
        <button onClick={onClose}>Close</button>
      </div>
    </dialog>
  );
}

// ---------------- свойства ----------------

const isDate = (v: PropValue) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
type Kind = 'text' | 'list' | 'number' | 'checkbox' | 'date';
const kindOf = (v: PropValue): Kind => (Array.isArray(v) ? 'list' : typeof v === 'boolean' ? 'checkbox' : typeof v === 'number' ? 'number' : isDate(v) ? 'date' : 'text');
const EMPTY: Record<Kind, PropValue> = { text: '', list: [], number: 0, checkbox: false, date: '' };

function Properties({ props, values, text, onChange }: { props: { key: string; value: PropValue }[]; values: Config['values']; text: string; onChange: (t: string) => void }) {
  const [adding, setAdding] = useState(false);
  const set = (key: string, v: PropValue) => onChange(setProp(text, key, v));
  return (
    <div className="props" aria-label="Properties">
      {props.map(({ key, value }) => (
        <div className="prop" key={key}>
          <span className="prop-key ellipsis" title={key}>
            {key}
          </span>
          <PropInput name={key} value={value} options={key === 'type' ? values.type : key === 'area' ? values.area : null} onCommit={(v) => set(key, v)} />
          <button className="icon-btn prop-del" aria-label={`Remove ${key}`} onClick={() => onChange(deleteProp(text, key))}>
            ×
          </button>
        </div>
      ))}
      {adding ? (
        <AddProp onAdd={(k, kind) => (setAdding(false), set(k, kind === 'date' ? today() : EMPTY[kind]))} onCancel={() => setAdding(false)} taken={props.map((p) => p.key)} />
      ) : (
        <button className="link props-add" onClick={() => setAdding(true)}>
          + Add property
        </button>
      )}
    </div>
  );
}

function PropInput({ name, value, options, onCommit }: { name: string; value: PropValue; options: string[] | null; onCommit: (v: PropValue) => void }) {
  const kind = kindOf(value);
  const [draft, setDraft] = useState(String(value ?? ''));
  useEffect(() => setDraft(Array.isArray(value) ? '' : String(value ?? '')), [value]);
  const id = `dl-${name.replace(/\W/g, '')}`;
  if (kind === 'checkbox') return <input type="checkbox" checked={value as boolean} aria-label={name} onChange={(e) => onCommit(e.target.checked)} />;
  if (kind === 'date') return <input type="date" value={value as string} aria-label={name} onChange={(e) => e.target.value && onCommit(e.target.value)} />;
  if (kind === 'list') {
    const list = (value as PropValue[]).map(String);
    return (
      <span className="prop-list">
        {list.map((x, i) => (
          <span className="chip" key={`${x}${i}`}>
            {x}
            <button aria-label={`Remove ${x}`} onClick={() => onCommit(list.filter((_, j) => j !== i))}>
              ×
            </button>
          </span>
        ))}
        <input
          value={draft}
          aria-label={`Add to ${name}`}
          placeholder="Add…"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && draft.trim()) (e.preventDefault(), onCommit([...list, draft.trim()]), setDraft(''));
          }}
        />
      </span>
    );
  }
  const commit = () => {
    const v = kind === 'number' ? Number(draft) : draft;
    if (kind === 'number' && !Number.isFinite(v)) return setDraft(String(value));
    if (v !== value && !(value === null && draft === '')) onCommit(v);
  };
  return (
    <>
      <input
        type={kind === 'number' ? 'number' : 'text'}
        value={draft}
        aria-label={name}
        {...(options && { list: id })}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), commit())}
      />
      {options && (
        <datalist id={id}>
          {options.map((o) => (
            <option key={o} value={o} />
          ))}
        </datalist>
      )}
    </>
  );
}

function AddProp({ onAdd, onCancel, taken }: { onAdd: (key: string, kind: Kind) => void; onCancel: () => void; taken: string[] }) {
  const [key, setKey] = useState('');
  const [kind, setKind] = useState<Kind>('text');
  const bad = !key.trim() || taken.includes(key.trim()) || /[:#\n]/.test(key);
  return (
    <form className="prop prop-new" onSubmit={(e) => (e.preventDefault(), !bad && onAdd(key.trim(), kind))}>
      <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="Property name" aria-label="Property name" autoFocus />
      <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label="Property type">
        <option value="text">Text</option>
        <option value="list">List</option>
        <option value="number">Number</option>
        <option value="checkbox">Checkbox</option>
        <option value="date">Date</option>
      </select>
      <button type="submit" disabled={bad}>
        Add
      </button>
      <button type="button" className="link" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

// ---------------- ссылки и оглавление ----------------

function LinksPanel({ path, doc, version, view, onPick }: { path: string; doc: string; version: number; view: { current: EditorView | null }; onPick?: () => void }) {
  const { data, reload } = useApi<{ backlinks: LinkRow[]; outgoing: LinkRow[] }>(`/vault/links?path=${enc(path)}`);
  useEffect(() => {
    if (version) reload();
  }, [version, reload]);
  const outline = useMemo(() => {
    const out: { level: number; text: string; line: number }[] = [];
    let fence = false;
    doc.split('\n').forEach((l, i) => {
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      const m = !fence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
      if (m) out.push({ level: m[1]!.length, text: m[2]!, line: i + 1 });
    });
    return out;
  }, [doc]);
  const jump = (line: number) => {
    const v = view.current;
    if (!v) return;
    const pos = v.state.doc.line(Math.min(line, v.state.doc.lines)).from;
    v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: 80 }) });
    v.focus();
    onPick?.();
  };
  const out = data?.outgoing ?? [];
  const resolved = [...new Map(out.filter((l) => l.path).map((l) => [l.path!, l])).values()];
  const unresolved = [...new Set(out.filter((l) => !l.path).map((l) => l.toName))];
  return (
    <div className="links-panel">
      <h2 className="notes-sub">Backlinks</h2>
      {data?.backlinks.length ? (
        <ul className="notes-list">
          {data.backlinks.map((l) => (
            <li key={`${l.from}:${l.line}`}>
              <a href={href(l.from)} onClick={onPick}>
                <span className="notes-title">{noteName(l.from)}</span>
                <span className="notes-snippet">{l.context}</span>
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">No notes link here yet.</p>
      )}
      <h2 className="notes-sub">Outgoing</h2>
      {resolved.length ? (
        <ul className="notes-list">
          {resolved.map((l) => (
            <li key={l.path!}>
              <a href={href(l.path!)} onClick={onPick}>
                <span className="notes-title">{noteName(l.path!)}</span>
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">No links in this note.</p>
      )}
      {unresolved.length > 0 && (
        <>
          <h3 className="notes-sub small">Not created yet</h3>
          <ul className="notes-list">
            {unresolved.map((n) => (
              <li key={n}>
                <button className="link cm-wiki-missing" onClick={() => void createNote(n).then((p) => (onPick?.(), go(p)))}>
                  {n}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <h2 className="notes-sub">Outline</h2>
      {outline.length ? (
        <ul className="outline">
          {outline.map((h) => (
            <li key={h.line} style={{ paddingLeft: `${(h.level - 1) * 12}px` }}>
              <button className="link" onClick={() => jump(h.line)}>
                {h.text}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">No headings.</p>
      )}
    </div>
  );
}

// ---------------- слияние ----------------

function MergeScreen({ merged, onDone }: { merged: Merged; onDone: (text: string) => void }) {
  const conflicts = merged.chunks.flatMap((c) => ('conflict' in c ? [c.conflict] : []));
  const [choices, setChoices] = useState<Choice[]>(() => conflicts.map(() => 'mine'));
  const [result, setResult] = useState(() => resolve(merged, choices));
  const choose = (i: number, c: Choice) => {
    const next = choices.map((x, j) => (j === i ? c : x));
    setChoices(next);
    setResult(resolve(merged, next));
  };
  return (
    <div className="merge" role="region" aria-label="Resolve conflict">
      <h2>Resolve conflict</h2>
      <p className="muted">This note changed in Obsidian while you were editing. Pick a version for each conflict, then save.</p>
      {merged.keyConflicts.length > 0 && <p className="muted small">Properties changed on both sides — yours kept: {merged.keyConflicts.join(', ')}.</p>}
      {conflicts.map((c, i) => (
        <div className="merge-card" key={i}>
          <div className="merge-sides">
            <div>
              <span className="muted small">Mine</span>
              <pre>{c.mine.join('\n') || ' '}</pre>
            </div>
            <div>
              <span className="muted small">Theirs</span>
              <pre>{c.theirs.join('\n') || ' '}</pre>
            </div>
          </div>
          <div className="segmented" role="radiogroup" aria-label={`Conflict ${i + 1}`}>
            {(['mine', 'theirs', 'both'] as const).map((k) => (
              <button key={k} role="radio" aria-checked={choices[i] === k} className={choices[i] === k ? 'on' : ''} onClick={() => choose(i, k)}>
                {k === 'mine' ? 'Mine' : k === 'theirs' ? 'Theirs' : 'Both'}
              </button>
            ))}
          </div>
        </div>
      ))}
      <label className="stack-tight">
        <span className="muted small">Result — edit if needed</span>
        <textarea value={result} onChange={(e) => setResult(e.target.value)} rows={12} spellCheck={false} />
      </label>
      <div className="row-end">
        <button className="primary" onClick={() => onDone(result)}>
          Save merged
        </button>
      </div>
    </div>
  );
}

// ---------------- переименование, удаление, шаблоны ----------------

function RenameDialog({ path, onClose, before, after }: { path: string; onClose: () => void; before: () => Promise<string>; after: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [to, setTo] = useState(path.replace(/\.md$/i, ''));
  const [preview, setPreview] = useState<{ links: number; notes: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  const target = `${to.trim().replace(/\.md$/i, '')}.md`;
  useEffect(() => {
    setPreview(null);
    if (target === path || !to.trim()) return;
    const t = setTimeout(() => {
      api<{ links: number; notes: number }>('/vault/rename', { method: 'POST', body: { from: path, to: target, ifHash: '0'.repeat(64), dryRun: true } }).then(setPreview, (e: Error) => setError(e.message));
    }, 250);
    return () => clearTimeout(t);
  }, [target, path, to]);
  const run = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const ifHash = await before();
      const r = await api<{ path: string; updated: { path: string }[]; failed: { path: string; error: string }[] }>('/vault/rename', { method: 'POST', body: { from: path, to: target, ifHash } });
      const n = r.updated.length;
      flash = r.failed.length
        ? {
            text: `Renamed. ${r.failed.length} note${r.failed.length > 1 ? 's' : ''} not updated: ${r.failed.map((f) => noteName(f.path)).join(', ')}`,
            action: { label: 'Retry', run: () => api('/vault/relink', { method: 'POST', body: { from: path, to: r.path, paths: r.failed.map((f) => f.path) } }).then(() => undefined) },
          }
        : { text: n ? `Renamed — updated links in ${n} note${n > 1 ? 's' : ''}` : 'Renamed' };
      onClose();
      location.replace(href(r.path));
    } catch (err) {
      after();
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <dialog ref={ref} className="sheet" onClose={onClose}>
      <form className="stack" onSubmit={(e) => void run(e)}>
        <h2>Rename or move</h2>
        <label className="stack-tight">
          <span className="muted small">Folder and name</span>
          <input value={to} onChange={(e) => setTo(e.target.value)} autoFocus required />
        </label>
        <p className="muted small">{target === path ? 'Type a new name or folder.' : preview ? (preview.links ? `Update ${preview.links} link${preview.links > 1 ? 's' : ''} in ${preview.notes} note${preview.notes > 1 ? 's' : ''}` : 'No links to update') : 'Checking links…'}</p>
        {error && <p className="bad small">{error}</p>}
        <div className="row-end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy || target === path || !to.trim()}>
            Rename
          </button>
        </div>
      </form>
    </dialog>
  );
}

function ConfirmDelete({ path, onClose, run }: { path: string; onClose: () => void; run: () => Promise<void> }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className="sheet" onClose={onClose}>
      <div className="stack">
        <h2>Delete “{noteName(path)}”?</h2>
        <p className="muted">It moves to the vault trash (.trash), like deleting in Obsidian.</p>
        {error && <p className="bad small">{error}</p>}
        <div className="row-end">
          <button onClick={onClose}>Cancel</button>
          <button className="danger" onClick={() => void run().catch((e: Error) => setError(e.message))}>
            Delete
          </button>
        </div>
      </div>
    </dialog>
  );
}

function TemplatePicker({ onPick, onClose }: { onPick: (path: string) => void; onClose: () => void }) {
  const { data } = useApi<{ path: string; name: string }[]>('/vault/templates');
  return (
    <Sheet onClose={onClose} label="Insert template">
      <h2>Insert template</h2>
      {!data ? (
        <p className="muted">Loading…</p>
      ) : !data.length ? (
        <p className="muted">No templates in the templates folder.</p>
      ) : (
        <ul className="notes-list">
          {data.map((t) => (
            <li key={t.path}>
              <button onClick={() => onPick(t.path)}>{t.name}</button>
            </li>
          ))}
        </ul>
      )}
    </Sheet>
  );
}

const TURN: [TurnInto, string][] = [
  ['paragraph', 'Text'],
  ['h1', 'Heading 1'],
  ['h2', 'Heading 2'],
  ['h3', 'Heading 3'],
  ['todo', 'To-do'],
  ['bullet', 'Bullet list'],
  ['numbered', 'Numbered list'],
  ['quote', 'Quote'],
];
function BlockMenu({ rect, onClose, onTurn, onDuplicate, onDelete, onUp, onDown }: { rect: DOMRect; onClose: () => void; onTurn: (k: TurnInto) => void; onDuplicate: () => void; onDelete: () => void; onUp: () => void; onDown: () => void }) {
  const [turn, setTurn] = useState(false);
  useEffect(() => {
    const f = (e: PointerEvent) => !(e.target as HTMLElement).closest('.block-menu') && onClose();
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    setTimeout(() => addEventListener('pointerdown', f));
    addEventListener('keydown', k);
    return () => (removeEventListener('pointerdown', f), removeEventListener('keydown', k));
  }, [onClose]);
  return (
    <div className="popover block-menu" role="menu" style={{ top: Math.min(rect.bottom + 4, innerHeight - 320), left: Math.max(8, Math.min(rect.left, innerWidth - 220)) }}>
      {turn ? (
        TURN.map(([k, label]) => (
          <button role="menuitem" key={k} onClick={() => onTurn(k)}>
            {label}
          </button>
        ))
      ) : (
        <>
          <button role="menuitem" onClick={() => setTurn(true)}>
            Turn into…
          </button>
          <button role="menuitem" onClick={onUp}>
            Move up
          </button>
          <button role="menuitem" onClick={onDown}>
            Move down
          </button>
          <button role="menuitem" onClick={onDuplicate}>
            Duplicate
          </button>
          <button role="menuitem" className="bad" onClick={onDelete}>
            Delete
          </button>
        </>
      )}
    </div>
  );
}

// ---------------- панели ввода ----------------

const keep = (e: { preventDefault(): void }) => e.preventDefault(); // кнопка не забирает фокус (клавиатура и выделение остаются)

function SelectionBar({ at, view }: { at: { x: number; y: number }; view: { current: EditorView | null } }) {
  const v = () => view.current!;
  return (
    <div className="sel-bar" role="toolbar" aria-label="Format" style={{ left: at.x, top: at.y }} onPointerDown={keep} onMouseDown={keep}>
      <button aria-label="Bold" onClick={() => commands.wrap(v(), '**')}>
        <b>B</b>
      </button>
      <button aria-label="Italic" onClick={() => commands.wrap(v(), '*')}>
        <i>I</i>
      </button>
      <button aria-label="Code" onClick={() => commands.wrap(v(), '`')}>
        {'</>'}
      </button>
      <button aria-label="Highlight" onClick={() => commands.wrap(v(), '==')}>
        <mark>H</mark>
      </button>
      <button aria-label="Link" onClick={() => commands.link(v())}>
        Link
      </button>
    </div>
  );
}

/** Панель над клавиатурой iPhone (только при касании): позиция — по visualViewport. */
function KeyBar({ view, onTemplate }: { view: { current: EditorView | null }; onTemplate: () => void }) {
  const [inset, setInset] = useState(0);
  const [touch] = useState(() => matchMedia('(pointer: coarse), (max-width: 700px)').matches);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !touch) return;
    const f = () => setInset(Math.max(0, innerHeight - vv.height - vv.offsetTop));
    f();
    vv.addEventListener('resize', f);
    vv.addEventListener('scroll', f);
    return () => (vv.removeEventListener('resize', f), vv.removeEventListener('scroll', f));
  }, [touch]);
  if (!touch) return null;
  const v = () => view.current!;
  const btn = (label: string, aria: string, run: () => void) => (
    <button aria-label={aria} onClick={run}>
      {label}
    </button>
  );
  return (
    <div className="key-bar" role="toolbar" aria-label="Editing" style={{ bottom: inset }} onPointerDown={keep} onMouseDown={keep}>
      {btn('[[', 'Link to note', () => commands.insert(v(), '[[', true))}
      {btn('[ ]', 'To-do', () => commands.turn(v(), 'todo'))}
      {btn('H', 'Heading', () => commands.turn(v(), 'h2'))}
      {btn('⇥', 'Indent', () => commands.indent(v(), true))}
      {btn('⇤', 'Outdent', () => commands.indent(v(), false))}
      {btn('↶', 'Undo', () => (undo(v()), v().focus()))}
      {btn('↷', 'Redo', () => (redo(v()), v().focus()))}
      {btn('▤', 'Insert template', onTemplate)}
    </div>
  );
}
