// Life → Money (5.7, v2): неделя по лимитам, черновики Acc, импорт выписок N26 / Wise / Monobank (PDF и CSV), записи месяца и настройки. Решения — мои.
import { useState, type FormEvent } from 'react';
import type { MoneyCategory, MoneyEntry } from '@kityz/orchestrator/db';
import { api, getToken, useApi, useLive } from './api.ts';
import { Entity } from './entities/Entity.tsx';
import { LifeSwitch } from './life.tsx';
import { Meter } from './activity.tsx';

interface Week {
  from: string;
  to: string;
  daysLeft: number;
  categories: { id: string; label: string; spent: number; limit: number | null }[];
  spent: number;
  limit: number | null;
}
const TAGS = ['', 'solo', 'friends', 'girlfriend'];
const eur = (c: number) => `${(c / 100).toFixed(2).replace('.', ',')} €`;
const de = (d: string) => `${d.slice(8)}.${d.slice(5, 7)}`;
const BANK: Record<string, string> = { n26: 'N26', wise: 'Wise', mono: 'Monobank', tr: 'Trade Republic', cash: 'Cash' };
/** The original amount when the bank booked it in another currency: "304,07 UAH". */
const orig = (e: MoneyEntry) => (e.fx ? ` · ${(Math.abs(e.amountCents) / 100).toFixed(2).replace('.', ',')} ${e.currency}` : '');
const FLAG: Record<string, string> = { check: 'check the amount', date: 'unusual date', category: 'unknown category', items: 'items ≠ total', duplicate: 'maybe a duplicate', matched: 'matched with a receipt', own: 'own transfer' };

export function Money() {
  const { data: week, reload: reloadWeek } = useApi<Week>('/money/week');
  const { data: drafts, reload: reloadDrafts } = useApi<MoneyEntry[]>('/money/entries?status=draft');
  const { data: settings, reload: reloadSettings } = useApi<{ weekStart: number; ownNames: string[]; categories: MoneyCategory[] }>('/money/settings');
  const [ym, setYm] = useState(() => new Date().toISOString().slice(0, 7));
  const { data: entries, reload: reloadEntries } = useApi<MoneyEntry[]>(`/money/entries?status=accepted&from=${ym}-01&to=${ym}-31`);
  const [tab, setTab] = useState<'week' | 'month' | 'entries' | 'settings'>('week');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useLive((d) => {
    if (d.type !== 'money.updated') return;
    reloadWeek();
    reloadDrafts();
    reloadEntries();
  });
  const cats = settings?.categories ?? [];
  const label = (id: string) => cats.find((c) => c.id === id)?.label ?? id;
  const bob = (drafts ?? []).filter((e) => !e.importId);
  const imports = [...new Set((drafts ?? []).filter((e) => e.importId).map((e) => e.importId!))];

  const importFiles = async (files: File[]) => {
    setError(null);
    setNotice(null);
    const done: string[] = [];
    for (const f of files) {
      const pdf = /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
      if (f.size > (pdf ? 3 : 2) * 1024 * 1024) {
        setError(`${f.name} is larger than ${pdf ? 3 : 2} MB: export a shorter period`);
        continue;
      }
      const body = pdf ? { name: f.name, pdf: await base64(f) } : { name: f.name, text: await f.text() };
      await api<{ bank: string; rows: unknown[]; skipped: number; mismatches: number }>('/money/import', { method: 'POST', body }).then(
        (r) => done.push(`${BANK[r.bank] ?? r.bank}: ${r.rows.length} new${r.skipped ? `, ${r.skipped} already in` : ''}${r.mismatches ? `. The bank's balance does not add up in ${r.mismatches} place${r.mismatches > 1 ? 's' : ''}: compare with the statement` : ''}`),
        (e: Error) => setError(`${f.name}: ${e.message}`),
      );
    }
    if (done.length) setNotice(done.join(' · '));
    reloadDrafts();
  };
  const exportCsv = async () => {
    const r = await fetch(`/api/money/export.csv?ym=${ym}`, { headers: { authorization: `Bearer ${getToken() ?? ''}` } });
    const url = URL.createObjectURL(await r.blob());
    Object.assign(document.createElement('a'), { href: url, download: `kityz-${ym}.csv` }).click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="money">
      <LifeSwitch at="money" />
      <header className="screen-head money-head">
        <div className="row">
          <h1 className="grow">Money</h1>
          <label className="button-like secondary">
            Import statement
            <input type="file" hidden multiple accept=".csv,.pdf,text/csv,application/pdf" onChange={(e) => (e.target.files?.length && void importFiles([...e.target.files]), (e.target.value = ''))} />
          </label>
        </div>
        <div className="segmented" role="tablist">
          {(['week', 'month', 'entries', 'settings'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
              {t === 'week' ? 'This week' : t === 'month' ? 'Month' : t === 'entries' ? 'Entries' : 'Limits'}
            </button>
          ))}
        </div>
      </header>
      {error && <p className="error">{error}</p>}
      {notice && <p className="muted small">{notice}</p>}

      {tab === 'week' && (
        <>
          <AddExpense cats={cats} onAdded={() => (reloadWeek(), reloadEntries())} />
          {week && <WeekBars w={week} />}
          {bob.map((e) => (
            <DraftCard key={e.id} e={e} cats={cats} onDone={reloadDrafts} />
          ))}
          {imports.map((id) => (
            <ImportCard key={id} id={id} rows={(drafts ?? []).filter((e) => e.importId === id)} cats={cats} onDone={() => (reloadDrafts(), reloadWeek())} />
          ))}
          {week && !bob.length && !imports.length && (
            <p className="muted small">You can also send Acc a photo of a receipt, or import a bank statement (N26, Wise or Monobank) above: those wait here for your check.</p>
          )}
        </>
      )}

      {tab === 'month' && <MonthView cats={cats} onImport={importFiles} onCheck={() => setTab('week')} />}

      {tab === 'entries' && (
        <>
          <div className="row">
            <input type="month" value={ym} onChange={(e) => setYm(e.target.value)} />
            <span className="grow muted small">{entries ? `${entries.length} entries · ${eur(entries.filter((e) => e.direction === 'out' && e.space !== 'savings').reduce((n, e) => n + e.amountEurCents, 0))}` : ''}</span>
            <button className="secondary small" onClick={() => void exportCsv()}>
              Export CSV
            </button>
            <button className="secondary small" onClick={() => void api('/money/month/draft', { method: 'POST', body: { ym } }).then(() => (location.hash = '#/chat/acc'), (e: Error) => setError(e.message))}>
              Review with Acc
            </button>
          </div>
          <ul className="list money-entries">
            {entries?.map((e) => (
              <li key={e.id} className="card task">
                <span className="brief-time">{de(e.date)}</span>
                <span className="grow ellipsis">
                  {e.merchant || '—'} <span className="muted small">· {label(e.category)}{e.tag ? ` · ${e.tag}` : ''}{e.account ? ` · ${BANK[e.account] ?? e.account}` : ''}{orig(e)}</span>
                </span>
                <strong className="num">{e.direction === 'in' ? '+' : ''}{eur(Math.abs(e.amountEurCents))}</strong>
                <DeleteButton onYes={() => void api(`/money/entries/${e.id}`, { method: 'DELETE' }).then(reloadEntries)} />
              </li>
            ))}
          </ul>
        </>
      )}

      {tab === 'settings' && settings && <Settings s={settings} onSaved={() => (reloadSettings(), reloadWeek())} />}
    </section>
  );
}

/** Дата по местному времени: сегодня минус `back` дней. */
const localDay = (back: number) => new Date(Date.now() - back * 86_400_000).toLocaleDateString('en-CA');

/** Записать трату: сумма и категория, при желании — что это. Дата — сегодня или вчера. */
function AddExpense({ cats, onAdded }: { cats: MoneyCategory[]; onAdded: () => void }) {
  const options = cats.filter((c) => c.space !== 'income' && c.space !== 'savings');
  const [amount, setAmount] = useState('');
  const [what, setWhat] = useState('');
  const [picked, setPicked] = useState('');
  const [back, setBack] = useState(0);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState<{ id: string; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const category = options.find((c) => c.id === picked) ?? options[0];
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!category || !amount.trim()) return;
    setBusy(true);
    setError(null);
    void api<MoneyEntry>('/money/entries', { method: 'POST', body: { date: localDay(back), amount: amount.trim(), merchant: what.trim(), category: category.id } })
      .then(
        (r) => {
          setAdded({ id: r.id, text: `${eur(Math.abs(r.amountEurCents))} · ${category.label}` });
          setAmount('');
          setWhat('');
          setBack(0);
          onAdded();
        },
        (x: Error) => setError(x.message),
      )
      .finally(() => setBusy(false));
  };
  const undo = (id: string) => void api(`/money/entries/${id}`, { method: 'DELETE' }).then(() => (setAdded(null), onAdded()), (x: Error) => setError(x.message));
  return (
    <form className="card money-add" onSubmit={save}>
      <strong>Add an expense</strong>
      <div className="money-add-fields">
        <label className="money-sum">
          <input inputMode="decimal" placeholder="0,00" aria-label="Amount in euros" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <span aria-hidden="true">€</span>
        </label>
        <input placeholder="What was it?" aria-label="What was it" maxLength={120} value={what} onChange={(e) => setWhat(e.target.value)} />
      </div>
      <div className="chips" role="radiogroup" aria-label="Category">
        {options.map((c) => (
          <button key={c.id} type="button" role="radio" aria-checked={c === category} className={`chip ${c === category ? 'active' : ''}`} onClick={() => setPicked(c.id)}>
            {c.label}
          </button>
        ))}
      </div>
      <div className="row">
        <div className="segmented" role="radiogroup" aria-label="Day">
          {['Today', 'Yesterday'].map((d, i) => (
            <button key={d} type="button" role="radio" aria-checked={back === i} className={back === i ? 'on' : ''} onClick={() => setBack(i)}>
              {d}
            </button>
          ))}
        </div>
        <span className="grow" />
        <button type="submit" disabled={busy || !category || !amount.trim()}>
          Add
        </button>
      </div>
      {added && (
        <p className="small" role="status">
          Added {added.text}.{' '}
          <button type="button" className="link" onClick={() => undo(added.id)}>
            Undo
          </button>
        </p>
      )}
      {error && <p className="error small">{error}</p>}
    </form>
  );
}

function WeekBars({ w }: { w: Week }) {
  return (
    <div className="card money-week">
      <div className="row">
        <strong className="grow">
          {de(w.from)} – {de(w.to)}
        </strong>
        <span className="num">
          {eur(w.spent)}
          {w.limit !== null && ` / ${eur(w.limit)}`}
        </span>
      </div>
      <p className="muted small">{w.daysLeft ? `${w.daysLeft} day${w.daysLeft === 1 ? '' : 's'} left` : 'Last day of the week'}</p>
      {w.categories.map((c) => (
        <div key={c.id} className="money-bar">
          <div className="row small">
            <span className="grow">{c.label}</span>
            <span className="num">
              {eur(c.spent)}
              {c.limit !== null ? ` / ${eur(c.limit)}` : ''}
            </span>
          </div>
          {c.limit ? (
            <span className={`meter${c.spent > c.limit ? ' over' : c.spent >= c.limit * 0.9 ? ' warn' : ''}`} role="img" aria-label={`${c.label}: ${eur(c.spent)} of ${eur(c.limit)}`}>
              <span style={{ width: `${Math.max(0, Math.min(100, (c.spent / c.limit) * 100))}%` }} />
            </span>
          ) : null}
        </div>
      ))}
      {w.limit === null && <p className="muted small">No weekly limits yet — set them in Limits.</p>}
    </div>
  );
}

function DraftCard({ e, cats, onDone }: { e: MoneyEntry; cats: MoneyCategory[]; onDone: () => void }) {
  const [category, setCategory] = useState(e.category);
  const [tag, setTag] = useState(e.tag ?? '');
  const [amount, setAmount] = useState((e.amountCents / 100).toFixed(2).replace('.', ','));
  const [error, setError] = useState<string | null>(null);
  const changedAmount = amount !== (e.amountCents / 100).toFixed(2).replace('.', ',');
  const act = (path: string, body?: object) => api(`/money/entries/${e.id}/${path}`, { method: 'POST', body: body ?? {} }).then(onDone, (x: Error) => setError(x.message));
  return (
    <div className="card approval">
      <div className="row">
        <Entity agent="acc" size={36} />
        <strong className="grow ellipsis">{e.merchant}</strong>
        <span className="muted small">{de(e.date)}</span>
      </div>
      <span className="muted small">Acc read this from a document. Check the amount and the category, then accept.</span>
      <div className="row wrap">
        <input className="money-amount" inputMode="decimal" value={amount} onChange={(x) => setAmount(x.target.value)} aria-label="Amount" />
        <span className="muted">{e.fx ? `${e.currency} · ${eur(e.amountEurCents)}` : '€'}</span>
        <select value={category} onChange={(x) => setCategory(x.target.value)} aria-label="Category">
          {cats.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
        {e.tag && (
          <select value={tag} onChange={(x) => setTag(x.target.value)} aria-label="Tag">
            {TAGS.map((t) => (
              <option key={t} value={t}>
                {t || 'no tag'}
              </option>
            ))}
          </select>
        )}
      </div>
      {e.flags.length > 0 && <div className="error small">{e.flags.map((f) => FLAG[f] ?? f).join(' · ')}</div>}
      {e.note && <div className="muted small">{e.note}</div>}
      <div className="row">
        <button onClick={() => void act('accept', { category, tag: tag || null, ...(changedAmount && { amount }) })}>Accept</button>
        <button className="danger" onClick={() => void act('reject')}>
          Reject
        </button>
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

/** Импорт выписки — одна карточка: галочки, категория в строке, «Accept checked». */
function ImportCard({ id, rows, cats, onDone }: { id: string; rows: MoneyEntry[]; cats: MoneyCategory[]; onDone: () => void }) {
  const [off, setOff] = useState<Set<string>>(() => new Set(rows.filter((r) => r.flags.includes('own')).map((r) => r.id)));
  const [cat, setCat] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const known = rows.filter((r) => r.category !== 'other').length;
  const commit = (all: boolean) =>
    api(`/money/import/${id}/commit`, { method: 'POST', body: { rows: rows.map((r) => ({ id: r.id, accept: all || !off.has(r.id), ...(cat[r.id] && { category: cat[r.id] }) })) } }).then(onDone, (e: Error) => setError(e.message));
  return (
    <div className="card approval">
      <div className="row">
        <Entity agent="acc" size={36} />
        <strong className="grow">Import {BANK[rows[0]?.account ?? ''] ?? 'statement'} · {rows.length} rows</strong>
        <span className="muted small">{known} categorized</span>
      </div>
      <details open={rows.length <= 12}>
        <summary className="small">Rows</summary>
        <ul className="list money-import">
          {rows.map((r) => (
            <li key={r.id} className="row small">
              <input type="checkbox" checked={!off.has(r.id)} onChange={() => setOff((s) => (s.has(r.id) ? new Set([...s].filter((x) => x !== r.id)) : new Set([...s, r.id])))} aria-label={`Accept ${r.merchant}`} />
              <span className="brief-time">{de(r.date)}</span>
              <span className="grow ellipsis">
                {r.merchant}
                {r.flags.length > 0 && <span className="muted"> · {r.flags.map((f) => FLAG[f] ?? f).join(', ')}</span>}
                {r.fx && <span className="muted">{orig(r)}</span>}
              </span>
              <select value={cat[r.id] ?? r.category} onChange={(e) => setCat((c) => ({ ...c, [r.id]: e.target.value }))} aria-label="Category">
                {cats.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
              <span className="num">{r.direction === 'in' ? '+' : ''}{eur(Math.abs(r.amountEurCents))}</span>
            </li>
          ))}
        </ul>
      </details>
      <div className="row">
        <button onClick={() => void commit(false)}>Accept checked</button>
        <button className="secondary" onClick={() => void commit(true)}>
          Accept all
        </button>
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

function DeleteButton({ onYes }: { onYes: () => void }) {
  const [sure, setSure] = useState(false);
  return sure ? (
    <button className="danger small" onClick={onYes} onBlur={() => setSure(false)} autoFocus>
      Delete?
    </button>
  ) : (
    <button className="icon-btn" onClick={() => setSure(true)} aria-label="Delete">
      ×
    </button>
  );
}

/** Лимиты в евро (в БД — центы); пусто — без лимита. */
function Settings({ s, onSaved }: { s: { weekStart: number; ownNames: string[]; categories: MoneyCategory[] }; onSaved: () => void }) {
  const [cats, setCats] = useState(s.categories);
  const [own, setOwn] = useState(s.ownNames.join(', '));
  const [weekStart, setWeekStart] = useState(s.weekStart);
  const [msg, setMsg] = useState<string | null>(null);
  // по умолчанию только недельные лимиты; месячные потолки — по просьбе (или если уже заданы)
  const [monthly, setMonthly] = useState(() => s.categories.some((c) => c.monthlyCapCents !== null));
  const toCents = (v: string) => (v.trim() ? Math.round(Number(v.replace(',', '.')) * 100) : null);
  const set = (id: string, k: 'weeklyLimitCents' | 'monthlyCapCents', v: string) => setCats((list) => list.map((c) => (c.id === id ? { ...c, [k]: toCents(v) } : c)));
  const save = () =>
    api('/money/settings', { method: 'PUT', body: { weekStart, ownNames: own.split(',').map((x) => x.trim()).filter(Boolean), categories: cats } }).then(
      () => (setMsg('Saved'), onSaved()),
      (e: Error) => setMsg(e.message),
    );
  return (
    <div className="card money-settings">
      <p className="muted small">How much you want to spend per week in each category. Leave a field empty for no limit.</p>
      <table>
        <thead>
          <tr>
            <th>Category</th>
            <th>Per week, €</th>
            {monthly && <th>Per month, €</th>}
          </tr>
        </thead>
        <tbody>
          {cats
            .filter((c) => monthly || c.space === 'weekly')
            .map((c) => (
              <tr key={c.id}>
                <td>{c.label}</td>
                <td>{c.space === 'weekly' && <input inputMode="decimal" defaultValue={c.weeklyLimitCents === null ? '' : c.weeklyLimitCents / 100} onChange={(e) => set(c.id, 'weeklyLimitCents', e.target.value)} aria-label={`${c.label} weekly limit`} />}</td>
                {monthly && (
                  <td>
                    <input inputMode="decimal" defaultValue={c.monthlyCapCents === null ? '' : c.monthlyCapCents / 100} onChange={(e) => set(c.id, 'monthlyCapCents', e.target.value)} aria-label={`${c.label} monthly cap`} />
                  </td>
                )}
              </tr>
            ))}
        </tbody>
      </table>
      <label className="small row">
        <input type="checkbox" checked={monthly} onChange={(e) => setMonthly(e.target.checked)} /> Also set monthly limits
      </label>
      <label className="small">
        Week starts on
        <select value={weekStart} onChange={(e) => setWeekStart(Number(e.target.value))}>
          {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((d, i) => (
            <option key={d} value={i + 1}>
              {d}
            </option>
          ))}
        </select>
      </label>
      <label className="small">
        My names in the statement (transfers between my own accounts are not spending)
        <input value={own} onChange={(e) => setOwn(e.target.value)} placeholder="Your name as N26 shows it" />
      </label>
      <div className="row">
        <button onClick={() => void save()}>Save</button>
        {msg && <span className="muted small">{msg}</span>}
      </div>
    </div>
  );
}

/** File → base64 without the data: prefix (PDF statements go to the server as JSON). */
const base64 = (f: File) =>
  new Promise<string>((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).slice(String(r.result).indexOf(',') + 1));
    r.onerror = () => no(new Error('Cannot read the file'));
    r.readAsDataURL(f);
  });

interface MonthPoint {
  ym: string;
  spent: number;
  income: number;
  byAccount: Record<string, number>;
  byCategory: Record<string, number>;
}
interface MonthFacts {
  ym: string;
  spent: number;
  income: number;
  byCategory: Record<string, number>;
  byTag: Record<string, number>;
  byAccount: Record<string, number>;
  byMerchant: Record<string, number>;
  avg3: { spent: number; byCategory: Record<string, number> };
  history: MonthPoint[];
  accounts: Record<string, number>;
  coverage: Record<string, { from: string; to: string; entries: number }>;
  drafts: number;
  closedAt: string | null;
  changedSinceClose: number;
}
const MON = (ym: string) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
const MONTH = (ym: string) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const thisYm = () => new Date().toISOString().slice(0, 7);
const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);
/** Whole euros for headlines and charts: "2 103 €". */
const eur0 = (c: number) => `${Math.round(c / 100).toLocaleString('de-DE').replace(/\./g, ' ')} €`;
const BANKS = ['n26', 'wise', 'mono'] as const;

/** Month: the answer first (how much, against usual, where it went), then the charts, then closing the month. */
function MonthView({ cats, onImport, onCheck }: { cats: MoneyCategory[]; onImport: (f: File[]) => Promise<void>; onCheck: () => void }) {
  // the year (chips, 12-month chart, banks) always ends at this month; the picked month has its own facts
  const { data: year, reload: reloadYear } = useApi<MonthFacts>(`/money/month?ym=${thisYm()}`);
  const withData = (year?.history ?? []).filter((p) => p.spent || p.income).map((p) => p.ym);
  const [picked, setPicked] = useState<string | null>(null);
  // by default the last month that has data and is over (the one to close), else the latest one
  const ym = picked ?? withData.filter((m) => m < thisYm()).at(-1) ?? withData.at(-1) ?? thisYm();
  const { data: m, reload } = useApi<MonthFacts>(`/money/month?ym=${ym}`);
  const [error, setError] = useState<string | null>(null);
  useLive((d) => {
    if (d.type !== 'money.updated') return;
    reload();
    reloadYear();
  });
  if (!m || !year) return null;
  const label = (id: string) => (id === 'rest' ? 'Everything else' : (cats.find((c) => c.id === id)?.label ?? id));
  // colours follow the category, not this month's rank: the 7 biggest of the whole year own the 7 colours;
  // the donut shows this month's 5 biggest of those, everything else folds into one grey slice
  const yearCats = new Map<string, number>();
  for (const p of year.history) for (const [k, v] of Object.entries(p.byCategory)) yearCats.set(k, (yearCats.get(k) ?? 0) + v);
  const colored = [...yearCats].sort((a, b) => b[1] - a[1]).slice(0, 7).map(([k]) => k);
  const color = (id: string) => (colored.includes(id) ? `var(--cat-${colored.indexOf(id) + 1})` : 'var(--cat-rest)');
  const shown = Object.keys(m.byCategory).filter((k) => colored.includes(k)).slice(0, 5);
  const slices = [...shown.map((id) => ({ id, value: m.byCategory[id] ?? 0 })), { id: 'rest', value: Object.entries(m.byCategory).filter(([k]) => !shown.includes(k)).reduce((n, [, v]) => n + v, 0) }].filter((s) => s.value > 0);
  // a bank that had statements before but none for this month: the numbers are not the whole month
  const missing = BANKS.filter((b) => !m.accounts[b] && m.coverage[b] && m.coverage[b].from <= `${ym}-31` && m.coverage[b].to < `${ym}-01`);
  const top = Object.entries(m.byCategory)[0];
  const diff = m.spent - m.avg3.spent;
  const left = m.income - m.spent;
  const close = () => api('/money/month/close', { method: 'POST', body: { ym } }).then(reload, (e: Error) => setError(e.message));
  const review = `Money/${ym} Finance Review.md`;

  return (
    <div className="money-month">
      <div className="money-chips" role="tablist" aria-label="Month">
        {withData.map((x) => (
          <button key={x} role="tab" aria-selected={x === ym} className={x === ym ? 'on' : ''} onClick={() => setPicked(x)} ref={x === ym ? (el) => el?.scrollIntoView({ block: 'nearest', inline: 'center' }) : undefined}>
            {MON(x)}
          </button>
        ))}
      </div>

      <div className="card money-headline" key={`h-${ym}`}>
        <span className="muted small">{MONTH(ym)}</span>
        <p className="money-answer">
          You spent <strong>{eur0(m.spent)}</strong>
          {m.avg3.spent ? (
            <>
              , {eur0(Math.abs(diff))} {diff >= 0 ? 'more' : 'less'} than usual ({eur0(m.avg3.spent)})
            </>
          ) : null}
          .{top ? <> Most went to {label(top[0])}: {eur0(top[1])} ({pct(top[1], m.spent)} %).</> : null}
        </p>
        {missing.length > 0 && (
          <p className="money-warn small">
            Not the whole month yet: no {missing.map((b) => BANK[b]).join(' or ')} statement for {MONTH(ym)}. Import it and the numbers fill in.
          </p>
        )}
        <div className="money-totals">
          <div>
            <span className="muted small">Spent</span>
            <strong className="num">{eur0(m.spent)}</strong>
          </div>
          <div>
            <span className="muted small">Income</span>
            <strong className="num">{eur0(m.income)}</strong>
          </div>
          <div>
            <span className="muted small">Left over</span>
            <strong className={`num${left < 0 ? ' bad' : ''}`}>
              {left < 0 ? '−' : '+'}
              {eur0(Math.abs(left))}
            </strong>
          </div>
        </div>
      </div>

      <div className="money-grid">
        <div className="card">
          <strong>Where it went</strong>
          <Donut key={`d-${ym}`} slices={slices} total={m.spent} color={color} label={label} />
        </div>
        <div className="card">
          <strong>12 months</strong>
          <YearBars h={year.history} picked={ym} onPick={setPicked} />
        </div>
      </div>

      <div className="money-banks">
        {BANKS.map((b) => {
          const cov = m.coverage[b];
          return (
            <div key={b} className={`card${m.accounts[b] ? '' : ' empty'}`}>
              <div className="row">
                <strong className="grow">{BANK[b]}</strong>
                <strong className="num">{m.accounts[b] ? eur0(m.byAccount[b] ?? 0) : '—'}</strong>
              </div>
              <MiniBars values={year.history.map((p) => p.byAccount[b] ?? 0)} picked={year.history.findIndex((p) => p.ym === ym)} label={`${BANK[b]}: spending per month, 12 months`} />
              <span className="muted small">
                {!cov ? 'nothing imported yet' : m.accounts[b] ? `spent in ${MON(ym)} · statements ${MON(cov.from.slice(0, 7))} ${cov.from.slice(2, 4)} – ${MON(cov.to.slice(0, 7))} ${cov.to.slice(2, 4)}` : `no statement for ${MON(ym)} · last one ends ${de(cov.to)}.${cov.to.slice(2, 4)}`}
              </span>
            </div>
          );
        })}
      </div>

      <div className="card">
        <strong>Categories against usual</strong>
        <ul className="list">
          {Object.entries(m.byCategory).map(([id, c]) => {
            const cap = cats.find((x) => x.id === id)?.monthlyCapCents ?? null;
            const avg = m.avg3.byCategory[id] ?? 0;
            return (
              <li key={id} className="money-bar">
                <div className="row small">
                  <span className="money-swatch" style={{ background: color(id) }} />
                  <span className="grow">{label(id)}</span>
                  <span className={`muted${avg && c - avg > 0 ? ' up' : ''}`}>{avg ? `${c >= avg ? '+' : '−'}${eur0(Math.abs(c - avg))} vs usual` : 'new'}</span>
                  <span className="num">
                    {eur0(c)}
                    {cap !== null ? ` / ${eur0(cap)}` : ''}
                  </span>
                </div>
                {cap !== null && <Meter value={c} max={cap} label={`${label(id)}: ${eur(c)} of ${eur(cap)}`} />}
              </li>
            );
          })}
        </ul>
        {Object.keys(m.byMerchant).length > 0 && (
          <p className="muted small">
            Top: {Object.entries(m.byMerchant).slice(0, 5).map(([k, c]) => `${k} ${eur0(c)}`).join(' · ')}
          </p>
        )}
      </div>

      <div className="card money-close">
        <strong>Close {MONTH(ym)}</strong>
        <p className="muted small">Once a month: import the statement of every bank, check the cards, close. Bob then compares the month with the 3 before it and writes what changed and what to try.</p>
        <div className="row small wrap">
          {BANKS.map((b) => (
            <span key={b} className={m.accounts[b] ? '' : 'muted'}>
              {BANK[b]} {m.accounts[b] ? `✓ ${m.accounts[b]}` : '· no statement'}
            </span>
          ))}
          <span className="grow" />
          <label className="button-like secondary small">
            Import
            <input type="file" hidden multiple accept=".csv,.pdf,text/csv,application/pdf" onChange={(e) => (e.target.files?.length && void onImport([...e.target.files]), (e.target.value = ''))} />
          </label>
        </div>
        {m.drafts > 0 && (
          <div className="row small">
            <span className="grow">{m.drafts} entries wait for a check</span>
            <button className="secondary small" onClick={onCheck}>
              Check
            </button>
          </div>
        )}
        {m.closedAt ? (
          <p className="small">
            Closed {de(m.closedAt.slice(0, 10))} ·{' '}
            <a className="link" href={`#/notes/${encodeURIComponent(review)}`}>
              Bob's review
            </a>
            {m.changedSinceClose > 0 && <span className="muted"> · {m.changedSinceClose} changes since then</span>}
          </p>
        ) : null}
        {(!m.closedAt || m.changedSinceClose > 0) && (
          <button disabled={m.drafts > 0} onClick={() => void close()}>
            {m.closedAt ? 'Close again' : `Close ${MON(ym)}`}
          </button>
        )}
        {error && <p className="error small">{error}</p>}
      </div>
    </div>
  );
}

/** Part of the whole: up to 5 coloured categories and the rest; the legend carries names, sums and shares. */
function Donut({ slices, total, color, label }: { slices: { id: string; value: number }[]; total: number; color: (id: string) => string; label: (id: string) => string }) {
  const [hi, setHi] = useState<string | null>(null);
  const sum = slices.reduce((n, s) => n + s.value, 0) || 1;
  const gap = slices.length > 1 ? 0.8 : 0;
  let at = 0;
  return (
    <div className="money-donut">
      <svg viewBox="0 0 42 42" role="img" aria-label={slices.map((s) => `${label(s.id)} ${eur0(s.value)}`).join(', ')}>
        <circle cx="21" cy="21" r="15.915" className="track" />
        {slices.map((s, i) => {
          const len = (s.value / sum) * 100;
          const seg = (
            <circle
              key={s.id}
              cx="21"
              cy="21"
              r="15.915"
              pathLength={100}
              className={`seg${hi && hi !== s.id ? ' dim' : ''}`}
              style={{ stroke: color(s.id), strokeDasharray: `${Math.max(0, len - gap)} ${100 - Math.max(0, len - gap)}`, strokeDashoffset: -at, ['--i' as string]: i }}
              onMouseEnter={() => setHi(s.id)}
              onMouseLeave={() => setHi(null)}
              onClick={() => setHi(hi === s.id ? null : s.id)}
            >
              <title>{`${label(s.id)}: ${eur0(s.value)} (${pct(s.value, sum)} %)`}</title>
            </circle>
          );
          at += len;
          return seg;
        })}
        <text x="21" y="20.5" className="donut-total">
          {eur0(hi ? (slices.find((s) => s.id === hi)?.value ?? 0) : total)}
        </text>
        <text x="21" y="25.5" className="donut-sub">
          {hi ? `${pct(slices.find((s) => s.id === hi)?.value ?? 0, sum)} %` : 'spent'}
        </text>
      </svg>
      <ul className="list money-legend">
        {slices.map((s) => (
          <li key={s.id} className={`row small${hi && hi !== s.id ? ' dim' : ''}`} onMouseEnter={() => setHi(s.id)} onMouseLeave={() => setHi(null)}>
            <span className="money-swatch" style={{ background: color(s.id) }} />
            <span className="grow ellipsis">{label(s.id)}</span>
            <span className="num">{eur0(s.value)}</span>
            <span className="muted num money-pct">{pct(s.value, sum)} %</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 12 months of spending as bars, income as a dashed line on the same axis; a bar picks its month. */
function YearBars({ h, picked, onPick }: { h: MonthPoint[]; picked: string; onPick: (ym: string) => void }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...h.flatMap((p) => [p.spent, p.income]));
  const w = 100 / h.length;
  const y = (v: number) => 40 - (v / max) * 38;
  const shown = h[hover ?? h.findIndex((p) => p.ym === picked)] ?? h.at(-1);
  return (
    <div className="chart money-year">
      <div className="row small muted legend">
        <span className="key bar" /> spent <span className="key dashed" /> income
      </div>
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label="Spending and income per month, 12 months">
        {h.map((p, i) => (
          <rect
            key={p.ym}
            x={i * w + w * 0.18}
            width={w * 0.64}
            y={y(p.spent)}
            height={40 - y(p.spent)}
            className={`bar-spent${p.ym === picked ? ' picked' : ''}`}
            style={{ ['--i' as string]: i }}
          />
        ))}
        <polyline points={h.map((p, i) => `${i * w + w / 2},${y(p.income)}`).join(' ')} fill="none" className="line-income" vectorEffect="non-scaling-stroke" />
        {h.map((p, i) => (
          <rect key={`hit-${p.ym}`} x={i * w} width={w} y="0" height="40" fill="transparent" className="hit" onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} onClick={() => onPick(p.ym)}>
            <title>{`${MON(p.ym)}: spent ${eur0(p.spent)}, income ${eur0(p.income)}`}</title>
          </rect>
        ))}
      </svg>
      <div className="row small muted money-axis">
        <span>{MON(h[0]?.ym ?? '')}</span>
        <span className="grow" />
        <span>{MON(h.at(-1)?.ym ?? '')}</span>
      </div>
      {shown && (
        <div className="small chart-caption">
          {MONTH(shown.ym)}: spent {eur0(shown.spent)} · income {eur0(shown.income)} ·{' '}
          <span className={shown.income - shown.spent < 0 ? 'bad' : ''}>
            {shown.income >= shown.spent ? '+' : '−'}
            {eur0(Math.abs(shown.income - shown.spent))}
          </span>
        </div>
      )}
    </div>
  );
}

/** One bank, 12 months, one series: no legend, the row names it. */
function MiniBars({ values, picked, label }: { values: number[]; picked: number; label: string }) {
  const max = Math.max(1, ...values);
  const w = 100 / Math.max(1, values.length);
  return (
    <svg className="money-mini" viewBox="0 0 100 20" preserveAspectRatio="none" role="img" aria-label={label}>
      {values.map((v, i) => (
        <rect key={i} x={i * w + w * 0.15} width={w * 0.7} y={20 - (v / max) * 19} height={(v / max) * 19} className={i === picked ? 'picked' : ''} style={{ ['--i' as string]: i }} />
      ))}
    </svg>
  );
}
