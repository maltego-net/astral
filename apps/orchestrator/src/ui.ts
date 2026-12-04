// WebSocket /ui: живые дельты для веб-приложения. Браузер не умеет ставить заголовки,
// поэтому вход по одноразовому билету: POST /ui/ticket (с токеном) → GET /ui?ticket=…
// Токен приложения в URL не попадает. Команды — только через REST; входящие кадры игнорируются.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';

export type UiDelta = 'job.event' | 'job.updated' | 'task.updated' | 'message.created' | 'agent.updated' | 'machine.updated' | 'reminder.updated' | 'approval.updated' | 'engine.updated' | 'queue.updated' | 'control.updated' | 'celebrate' | 'easter_egg' | 'attachment.updated' | 'browser.updated' | 'session.updated' | 'session.deleted' | 'session.message' | 'groups.updated';

export interface UiOptions {
  ticketTtlMs?: number;
  maxClients?: number;
  pingIntervalMs?: number;
}

export function uiRoutes(app: FastifyInstance, o: UiOptions = {}) {
  const ttl = o.ticketTtlMs ?? 30_000;
  const max = o.maxClients ?? 10;
  const tickets = new Map<string, number>(); // билет → когда истекает
  const clients = new Set<WebSocket>();

  app.post('/ui/ticket', async () => {
    const now = Date.now();
    for (const [t, exp] of tickets) if (exp < now) tickets.delete(t);
    const ticket = randomBytes(24).toString('base64url');
    tickets.set(ticket, now + ttl);
    return { ticket };
  });

  app.get(
    '/ui',
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const t = (req.query as { ticket?: string }).ticket;
        const exp = t ? tickets.get(t) : undefined;
        if (t) tickets.delete(t); // одноразовый, даже если дальше откажем
        if (!exp || exp < Date.now()) return reply.code(401).send({ error: 'invalid or expired ticket' });
        if (clients.size >= max) return reply.code(503).send({ error: 'too many UI connections' });
      },
    },
    (socket) => {
      clients.add(socket);
      // пинг протокола WebSocket: браузер отвечает pong сам
      let alive = true;
      socket.on('pong', () => (alive = true));
      const timer = setInterval(() => {
        if (!alive) return socket.terminate();
        alive = false;
        socket.ping();
      }, o.pingIntervalMs ?? 30_000);
      socket.on('close', () => {
        clearInterval(timer);
        clients.delete(socket);
      });
      socket.on('error', () => {});
    },
  );

  return {
    broadcast(type: UiDelta, data: unknown) {
      const frame = JSON.stringify({ type, data });
      for (const c of clients) if (c.readyState === c.OPEN) c.send(frame);
    },
  };
}
