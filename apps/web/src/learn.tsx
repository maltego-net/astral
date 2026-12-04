// Life → Learn: ежедневная сессия карточек из Learning/*/Cards.md. Сначала вспоминаю и печатаю ответ, потом вижу верный,
// потом оцениваю (FSRS: Again / Hard / Good / Easy). Карточки пишет Tutor; плохую убираю одной кнопкой — он её исправит.
import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { api, useApi, useLive, type Message } from './api.ts';
import { Mic } from './voice/Mic.tsx';
import { Entity } from './entities/Entity.tsx';
import { LifeSwitch } from './life.tsx';
import { RowMenu, menuAt } from './menu.tsx';

interface LearnCard {
  id: string;
  deck: string;
  kind: string;
  front: string;
  back: string;
  fresh: boolean;
  lang: string | null;
  /** Через сколько мс карточка вернётся при оценке 1..4. */
  next: number[];
}
interface Today {
  cards: LearnCard[];
  due: number;
  fresh: number;
  decks: { deck: string; total: number; fresh: number; lang: string | null }[];
}
interface Week {
  answers: number;
  days: number;
  recall: number | null;
  decks: { deck: string; fresh: number; reviews: number; recall: number | null; mature: number }[];
  hardest: { front: string; deck: string; n: number }[];
}

const RATINGS = ['Again', 'Hard', 'Good', 'Easy'] as const;
/** Повтор в этой же сессии: карточка вернётся быстрее, чем через 20 минут. */
const SOON = 20 * 60_000;

export const span = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  return d < 60 ? `${d}d` : `${Math.round(d / 30)}mo`;
};

const norm = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[.,!?;:"'«»„“()\-–—]/g, ' ').replace(/\s+/g, ' ').trim();
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length]!;
}
/** Что надо было написать: у пропуска — только слова из пропуска (если пропуск один), иначе обратная сторона целиком. */
export function expected(c: Pick<LearnCard, 'kind' | 'front' | 'back'>): string {
  if (c.kind !== 'cloze') return c.back;
  const parts = c.front.split('[...]');
  if (parts.length !== 2) return c.back;
  const [pre, post] = parts as [string, string];
  return c.back.slice(pre.length, c.back.length - post.length).trim() || c.back;
}
/** right — совпало; close — опечатка (до 1 буквы на 8); wrong — нет. */
export function verdict(answer: string, want: string): 'right' | 'close' | 'wrong' {
  const a = norm(answer);
  const b = norm(want);
  if (a === b) return 'right';
  return a && distance(a, b) <= Math.max(1, Math.floor(b.length / 8)) ? 'close' : 'wrong';
}
/** Озвучить иностранный текст: та сторона, где нет кириллицы. */
const foreign = (c: LearnCard) => [c.back, c.front].find((s) => !/[а-яё]/i.test(s) && !s.includes('[...]')) ?? null;
function speak(text: string, lang: string) {
  if (!('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = lang;
  u.rate = 0.95;
  speechSynthesis.speak(u);
}

export function Learn({ talk = null }: { talk?: string | null }) {
  if (talk) return <Talk deck={talk} />;
  return <LearnHome />;
}

function LearnHome() {
  const { data, reload, error: loadError } = useApi<Today>('/learn/today');
  const { data: week } = useApi<Week>('/learn/week');
  const [queue, setQueue] = useState<LearnCard[] | null>(null);
  const [done, setDone] = useState({ seen: 0, again: 0 });
  const [error, setError] = useState<string | null>(null);

  if (queue) {
    return (
      <section className="learn">
        <Session
          queue={queue}
          onRated={(c, rating, next) => {
            setDone((d) => ({ seen: d.seen + 1, again: d.again + (rating === 1 ? 1 : 0) }));
            setQueue((q) => {
              const rest = q!.slice(1);
              return next && next.due - Date.now() < SOON ? [...rest, { ...c, fresh: false, next: next.next }] : rest;
            });
          }}
          onBad={(c) => setQueue((q) => q!.filter((x) => x.id !== c.id))}
          onError={setError}
          onClose={() => (setQueue(null), reload())}
        />
        {error && <p className="error" role="alert">{error}</p>}
        {queue.length === 0 && (
          <div className="card learn-end">
            <Entity agent="tutor" size={64} state="success" />
            <h2>Done for today</h2>
            <p className="muted">
              {done.seen} answers · {done.again} to practise again
            </p>
            <div className="row wrap">
              <a className="button" href="#/chat/tutor">Write 3 sentences with this week's words</a>
              <button type="button" className="secondary" onClick={() => (setQueue(null), setDone({ seen: 0, again: 0 }), reload())}>
                Back
              </button>
            </div>
          </div>
        )}
      </section>
    );
  }

  const total = data?.cards.length ?? 0;
  return (
    <section className="learn">
      <LifeSwitch at="learn" />
      <header className="screen-head title-row">
        <div>
          <h1>Learn</h1>
          <div className="muted small">{data ? `${data.due} to review · ${data.fresh} new · about ${Math.max(1, Math.round(total * 0.6))} min` : '…'}</div>
        </div>
        <Entity agent="tutor" size={56} state={data && !total ? 'success' : 'idle'} />
      </header>
      {(loadError || error) && <p className="error" role="alert">{loadError ?? error}</p>}
      <div className="card learn-start">
        {total ? (
          <button type="button" className="primary learn-go" onClick={() => setQueue(data!.cards)}>
            Start · {total} card{total > 1 ? 's' : ''}
          </button>
        ) : (
          <p className="muted">{data?.decks.length ? 'Nothing to review right now. New cards come tomorrow.' : 'No cards yet. Tell Tutor what you want to learn, or send it a new word.'}</p>
        )}
        <div className="row wrap">
          {data?.decks
            .filter((d) => d.lang)
            .map((d) => (
              <a key={d.deck} className="button" href={`#/learn/talk/${encodeURIComponent(d.deck)}`}>
                Speak {d.deck}
              </a>
            ))}
          <a className="button" href="#/chat/tutor">Talk to Tutor</a>
          <a className="button" href={`#/notes/${encodeURIComponent('Learning/Interests.md')}`}>Interests</a>
        </div>
      </div>
      {week && week.answers > 0 && (
        <section className="card learn-week" aria-label="This week">
          <h2>This week</h2>
          <p className="learn-week-sum">
            <span><strong>{week.answers}</strong> answers</span>
            <span><strong>{week.days}</strong> of 7 days</span>
            {week.recall !== null && <span><strong>{week.recall}%</strong> remembered</span>}
          </p>
          <ul className="list">
            {week.decks.map((d) => (
              <li key={d.deck} className="row">
                <span className="grow">{d.deck}</span>
                <span className="muted small">
                  {d.fresh} new · {d.reviews} reviews{d.recall !== null ? ` · ${d.recall}%` : ''} · {d.mature} long-term
                </span>
              </li>
            ))}
          </ul>
          {week.hardest.length > 0 && (
            <p className="muted small">
              Keeps slipping: {week.hardest.map((h) => h.front).join(' · ')}
            </p>
          )}
        </section>
      )}
      {!!data?.decks.length && (
        <ul className="list learn-decks" aria-label="Decks">
          {data.decks.map((d) => (
            <li key={d.deck} className="row">
              <a className="grow" href={`#/notes/${encodeURIComponent(`Learning/${d.deck}/Cards.md`)}`}>
                {d.deck}
              </a>
              <span className="muted small">
                {d.total} cards · {d.fresh} not seen yet
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Session({ queue, onRated, onBad, onError, onClose }: {
  queue: LearnCard[];
  onRated: (c: LearnCard, rating: number, next: { due: number; next: number[] } | null) => void;
  onBad: (c: LearnCard) => void;
  onError: (e: string) => void;
  onClose: () => void;
}) {
  const c = queue[0];
  const [answer, setAnswer] = useState('');
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<CSSProperties | null>(null);
  const started = useRef(Date.now());
  const input = useRef<HTMLInputElement>(null);
  // новая карточка — пустое поле, фокус, таймер заново (одна и та же карточка может вернуться — ключ по позиции в очереди не годится)
  const key = c ? `${c.id}:${queue.length}` : '';
  useEffect(() => {
    setAnswer('');
    setShown(false);
    setMenu(null);
    started.current = Date.now();
    input.current?.focus({ preventScroll: true });
  }, [key]);

  const rate = (rating: number) => {
    if (!c || busy) return;
    setBusy(true);
    api<{ due: string; next: number[] }>('/learn/review', { method: 'POST', body: { id: c.id, rating, ms: Math.min(3_600_000, Date.now() - started.current) } })
      .then((r) => onRated(c, rating, { due: Date.parse(r.due), next: r.next }), (e: Error) => onError(e.message))
      .finally(() => setBusy(false));
  };
  // клавиатура на компьютере: Enter — проверить, 1-4 — оценка
  useEffect(() => {
    if (!shown) return;
    const k = (e: KeyboardEvent) => {
      if ((e.target as Element | null)?.closest('input, textarea')) return;
      const n = Number(e.key);
      if (n >= 1 && n <= 4) rate(n);
    };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  });

  if (!c) return null;
  const want = expected(c);
  const v = shown && answer.trim() ? verdict(answer, want) : null;
  const say = c.lang ? foreign(c) : null;
  const check = (e: FormEvent) => {
    e.preventDefault();
    setShown(true);
    input.current?.blur();
  };
  return (
    <div className="learn-session">
      <div className="row learn-top">
        <button type="button" className="icon-btn" aria-label="End session" onClick={onClose}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
        <span className="grow muted small">
          {c.deck}
          {c.fresh ? ' · new' : ''}
        </span>
        <span className="muted small">{queue.length} left</span>
        <div className="todo-more">
          <button type="button" className="icon-btn" aria-label="Card options" aria-haspopup="menu" aria-expanded={!!menu} onClick={(e) => setMenu(menuAt(e.currentTarget))}>
            ⋯
          </button>
          {menu && (
            <RowMenu at={menu} label="Card options" onClose={() => setMenu(null)}>
              <button role="menuitem" onClick={() => (setMenu(null), void api(`/learn/cards/${c.id}/bad`, { method: 'POST', body: {} }).then(() => onBad(c), (e: Error) => onError(e.message)))}>
                Bad card — Tutor fixes it
              </button>
            </RowMenu>
          )}
        </div>
      </div>
      <div className="card learn-card" aria-live="polite">
        <p className="learn-front">{c.front}</p>
        <form onSubmit={check} className="learn-answer">
          <input
            ref={input}
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            placeholder={c.kind === 'cloze' ? 'Fill the gap' : 'Your answer'}
            aria-label="Your answer"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            readOnly={shown}
            {...(c.lang && { lang: c.lang })}
          />
          {!shown && <button type="submit">{answer.trim() ? 'Check' : 'Show'}</button>}
        </form>
        {shown && (
          <div className="learn-back" data-verdict={v ?? undefined}>
            {v && <span className="learn-verdict">{v === 'right' ? 'Correct' : v === 'close' ? 'Almost — check the spelling' : 'Not quite'}</span>}
            <p>{c.back}</p>
            {say && c.lang && (
              <button type="button" className="secondary small" onClick={() => speak(say, c.lang!)}>
                Listen
              </button>
            )}
          </div>
        )}
      </div>
      {shown && (
        <div className="learn-rate" role="group" aria-label="How well did you know it?">
          {RATINGS.map((label, i) => (
            <button key={label} type="button" className={i === 0 ? 'danger' : 'secondary'} disabled={busy} onClick={() => rate(i + 1)}>
              <strong>{label}</strong>
              <span className="muted small">{span(c.next[i] ?? 0)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Разговор голосом на языке колоды: отдельный чат Tutor «<Колода> · Talk». Держу микрофон и говорю,
 * проверяю распознанный текст (ошибки распознавания — не мои ошибки) и отправляю; ответ Tutor звучит вслух.
 * «Finish» — разбор ошибок по-русски, каждая ошибка становится карточкой.
 */
// один запрос на имя: два эффекта подряд (StrictMode, быстрый повторный вход) не создают два одинаковых чата
const talkChats = new Map<string, Promise<string>>();
const talkChat = (name: string) => {
  let p = talkChats.get(name);
  if (!p) {
    p = api<{ id: string; name: string }[]>('/agents/tutor/chats')
      .then((list) => list.find((c) => c.name === name) ?? api<{ id: string; name: string }>('/agents/tutor/chats', { method: 'POST', body: { name } }))
      .then((c) => c.id);
    p.catch(() => talkChats.delete(name));
    talkChats.set(name, p);
  }
  return p;
};

function Talk({ deck }: { deck: string }) {
  const { data: today } = useApi<Today>('/learn/today');
  const lang = today?.decks.find((d) => d.deck === deck)?.lang ?? null;
  const [chat, setChat] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [voice, setVoice] = useState(() => {
    try {
      return localStorage.getItem('kityz.talkVoice') !== 'off';
    } catch {
      return true;
    }
  });
  const name = `${deck} · Talk`;
  // чат разговора: найти по имени или создать
  useEffect(() => {
    talkChat(name).then((id) => setChat(id), (e: Error) => setError(e.message));
  }, [name]);
  const { data: messages, setData: setMessages } = useApi<Message[]>(chat ? `/agents/tutor/messages?limit=100&chat=${encodeURIComponent(chat)}` : null);
  useLive((d) => {
    if (d.type !== 'message.created' || !chat || d.data.thread !== `tutor:${chat}`) return;
    setMessages((m) => (m && !m.some((x) => x.id === d.data.id) ? [...m, d.data] : m));
    if (d.data.author === 'me') return;
    setWaiting(false);
    // ответ на языке колоды — вслух; разбор после Finish (по-русски) не читаем
    if (d.data.author === 'tutor' && voice && lang && !/[а-яё]/i.test(d.data.text)) speak(d.data.text, lang);
  });
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => void list.current?.scrollTo({ top: list.current.scrollHeight, behavior: 'smooth' }), [messages?.length, waiting]);
  const send = (t: string) => {
    if (!chat || !t.trim()) return;
    setText('');
    setError(null);
    setWaiting(true);
    void api('/agents/tutor/messages', { method: 'POST', body: { text: t.trim(), chat } }).catch((e: Error) => (setWaiting(false), setText(t), setError(e.message)));
  };
  const toggleVoice = () => {
    const v = !voice;
    setVoice(v);
    if (!v) speechSynthesis?.cancel();
    try {
      localStorage.setItem('kityz.talkVoice', v ? 'on' : 'off');
    } catch {}
  };
  return (
    <section className="learn talk">
      <header className="row learn-top">
        <a className="icon-btn" href="#/learn" aria-label="Back to Learn">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 6l-6 6 6 6" />
          </svg>
        </a>
        <div className="grow">
          <h1>Speak {deck}</h1>
          <div className="muted small">Hold the mic, speak, check the text, send. Finish for the review.</div>
        </div>
        <button type="button" className={`secondary small${voice ? ' on' : ''}`} aria-pressed={voice} onClick={toggleVoice}>
          {voice ? 'Voice on' : 'Voice off'}
        </button>
      </header>
      <div className="talk-log" ref={list} aria-live="polite">
        {messages?.length === 0 && !waiting && (
          <div className="talk-empty">
            <Entity agent="tutor" size={64} />
            <p className="muted">Say hello in {deck}. Tutor keeps the conversation going and does not correct you until you press Finish.</p>
          </div>
        )}
        {messages?.map((m) => (
          <div key={m.id} className={`msg from-${m.author === 'me' ? 'me' : m.author === 'system' ? 'system' : 'agent'}`}>
            {m.text}
            {m.author === 'tutor' && lang && !/[а-яё]/i.test(m.text) && (
              <button type="button" className="link small talk-say" onClick={() => speak(m.text, lang)}>
                Listen
              </button>
            )}
          </div>
        ))}
        {waiting && (
          <div className="typing">
            <span className="dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>{' '}
            Tutor is answering
          </div>
        )}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <form className="talk-bar" onSubmit={(e) => (e.preventDefault(), send(text))}>
        <Mic lang={lang?.slice(0, 2)} label={`Hold to speak ${deck}`} onResult={(r) => setText((t) => (t.trim() ? `${t.trim()} ${r.text}` : r.text))} />
        <textarea rows={1} value={text} onChange={(e) => setText(e.target.value)} placeholder="Your words appear here" aria-label="Your words" {...(lang && { lang })} />
        <button type="submit" disabled={!text.trim() || !chat} aria-label="Send">
          ↑
        </button>
      </form>
      <button type="button" className="secondary talk-finish" disabled={!messages?.length || waiting} onClick={() => send('Finish')}>
        Finish and review my mistakes
      </button>
    </section>
  );
}
