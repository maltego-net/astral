// Web Push: VAPID-ключи из .env, подписки браузеров в БД. Без ключей пуши выключены (логируем один раз).
// 5.2: каждое уведомление проходит pushDecision — в тихие часы проходят только urgent и напоминания с моим временем,
// остальное копится в push_outbox и уходит одним дайджестом в конце окна. Вне тихих часов — лимит частоты.
import webpush from 'web-push';
import type { Db } from './db.ts';
import { delivery, inQuiet, pushDecision, quietEnd, type NotifySettings } from './pushpolicy.ts';

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  /** `mailto:…` или `https://…` — контакт отправителя для push-сервисов. */
  subject: string;
}

export interface PushMessage {
  title: string;
  body: string;
  /** Что открыть по тапу: `/#/jobs/<id>`. */
  url?: string;
  /** Уведомления с одним tag заменяют друг друга. */
  tag?: string;
  /** Проходит тихие часы. Только: находка critical, мой !urgent, тестовый urgent-пуш (ТЗ 5.2 §5). */
  urgent?: boolean;
  /** Для тихих часов и дайджеста: напоминание (время выбрал я), одобрение, запуск агента. */
  kind?: 'reminder' | 'approval' | 'job' | 'agent' | 'brief' | 'alert';
  /** Правило повтора напоминания: HOURLY/MINUTELY ночью пропускаются. */
  repeat?: string | null;
}

type Subscription = ReturnType<Db['push']['list']>[number];
export type PushSender = (sub: Subscription, payload: string, opts: { TTL: number; urgency: 'high' | 'normal' | 'low' }) => Promise<unknown>;

const TAG_GAP_MS = 2 * 60_000;
const BURST = { max: 10, windowMs: 10 * 60_000 };
const STALE_MS = 24 * 3_600_000;

export function pushService(db: Db, vapid: VapidConfig | null, log: { warn: (o: object, m: string) => void }, sender?: PushSender, settings?: () => NotifySettings) {
  const send: PushSender = sender ?? ((sub, payload, opts) => webpush.sendNotification(sub, payload, { ...opts, vapidDetails: vapid! }));
  const lastByTag = new Map<string, number>();
  const pendingByTag = new Map<string, ReturnType<typeof setTimeout>>();
  const recent: number[] = [];

  /** Пуш на все подписки сразу; мёртвые (404/410 от push-сервиса) удаляются. Возвращает, сколько ушло. Не бросает. */
  async function deliver(m: PushMessage): Promise<number> {
    if (!vapid) return 0;
    const opts = delivery({ urgent: m.urgent, reminder: m.kind === 'reminder' || m.kind === 'brief', approval: m.kind === 'approval' });
    const payload = JSON.stringify(m);
    const results = await Promise.all(
      db.push.list().map(async (sub) => {
        try {
          await send(sub, payload, opts);
          return 1;
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) (db.push.remove(sub.endpoint), db.activity.log('push', m.kind ?? 'agent', 'gone'));
          else (log.warn({ status, host: new URL(sub.endpoint).host }, 'push failed'), db.activity.log('push', m.kind ?? 'agent', 'failed'));
          return 0;
        }
      }),
    );
    const n = results.reduce<number>((a, b) => a + b, 0);
    // 6.5: журнал отправки — дашборд Pushes (один раз на уведомление, не на подписку)
    if (n) db.activity.log('push', m.tag === 'digest' ? 'digest' : (m.kind ?? 'agent'), m.urgent ? 'urgent' : 'sent');
    return n;
  }

  const defer = (m: PushMessage, flushAfter: number, now: number) => (
    db.activity.log('push', m.kind ?? 'agent', 'deferred'),
    db.outbox.add({ tag: m.tag ?? null, kind: m.kind ?? 'agent', title: m.title, body: m.body, url: m.url ?? null, flushAfter: new Date(flushAfter).toISOString(), at: new Date(now).toISOString() })
  );

  /** Один пуш-дайджест: «While you were asleep: 2 approvals waiting, 3 runs finished». */
  async function flush(now = Date.now()): Promise<number> {
    const s = settings?.();
    const due = db.outbox.dueAt();
    if (!due || Date.parse(due) > now || (s && inQuiet(now, s))) return 0;
    const rows = db.outbox.take(new Date(now - STALE_MS).toISOString());
    if (!rows.length) return 0;
    for (const r of rows) db.activity.log('push', r.kind, 'digest');
    const n = (k: string) => rows.filter((r) => r.kind === k).length;
    const other = rows.length - n('approval') - n('job');
    const parts = [
      n('approval') && `${n('approval')} approval${n('approval') > 1 ? 's' : ''} waiting`,
      n('job') && `${n('job')} run${n('job') > 1 ? 's' : ''} finished`,
      other && `${other} update${other > 1 ? 's' : ''}`,
    ].filter(Boolean);
    return deliver({ title: s?.quietHours ? 'While you were asleep' : 'Kityz', body: parts.join(', '), url: n('approval') ? '/#/approvals' : '/#/team', tag: 'digest' });
  }

  return {
    publicKey: vapid?.publicKey ?? null,
    /** Решение по пушу: сразу, в дайджест или пропустить; вне тихих часов — лимит частоты. Возвращает, сколько ушло сейчас. */
    async notify(m: PushMessage, now = Date.now()): Promise<number> {
      const s = settings?.();
      if (s) {
        const d = pushDecision({ urgent: m.urgent, reminder: m.kind === 'reminder', brief: m.kind === 'brief', repeat: m.repeat, approval: m.kind === 'approval' }, now, s);
        if (d === 'drop') return (db.activity.log('push', m.kind ?? 'agent', 'dropped'), 0);
        if (d === 'defer') return (defer(m, quietEnd(now, s), now), 0);
      }
      if (!m.urgent) {
        // одинаковый tag — не чаще раза в 2 мин: новое заменяет ожидающее
        const last = m.tag ? lastByTag.get(m.tag) : undefined;
        if (m.tag && last !== undefined && now - last < TAG_GAP_MS) {
          clearTimeout(pendingByTag.get(m.tag));
          const tag = m.tag;
          pendingByTag.set(tag, setTimeout(() => (pendingByTag.delete(tag), lastByTag.set(tag, Date.now()), void deliver(m)), last + TAG_GAP_MS - now).unref());
          return 0;
        }
        // не больше 10 за 10 мин — остальное дайджестом через 10 мин
        while (recent.length && now - recent[0]! > BURST.windowMs) recent.shift();
        if (recent.length >= BURST.max) return (defer(m, now + BURST.windowMs, now), 0);
        recent.push(now);
        if (m.tag) lastByTag.set(m.tag, now);
      }
      return deliver(m);
    },
    flush,
  };
}
