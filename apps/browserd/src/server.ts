// HTTP поверх unix-сокета: POST /op — команда (JSON), GET /cast?tab= — кадры живого просмотра (NDJSON).
// Доступ — права файла сокета (0660, группа kityz-browser: только оркестратор). Тела команд не логируются.
import fs from 'node:fs';
import http from 'node:http';
import { OpError, type Op, type Robot } from './robot.ts';

export function serve(robot: Robot, socket: string, log: (msg: string) => void = () => {}): Promise<http.Server> {
  if (process.platform !== 'win32') fs.rmSync(socket, { force: true });
  const server = http.createServer((req, res) => {
    const reply = (code: number, body: unknown) => {
      if (res.headersSent) return res.end();
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? {}));
    };
    const url = new URL(req.url ?? '/', 'http://browserd');
    if (req.method === 'POST' && url.pathname === '/op') {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > 48 * 1024 * 1024) return req.destroy();
        chunks.push(c);
      });
      req.on('end', async () => {
        try {
          const op = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Op;
          if (typeof op?.op !== 'string') return reply(400, { error: 'op is required', code: 'bad' });
          reply(200, await robot.op(op));
        } catch (e) {
          if (e instanceof OpError) return reply(400, { error: e.message, code: e.code, ...(e.kind && { kind: e.kind }) });
          const msg = (e as Error).message.split('\n')[0] ?? 'error';
          log(`op failed: ${msg}`);
          reply(500, { error: msg });
        }
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/cast') {
      robot
        .cast(url.searchParams.get('tab') ?? '', (f) => res.write(`${JSON.stringify(f)}\n`))
        .then((stop) => {
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          res.flushHeaders();
          req.on('close', stop);
        })
        .catch((e: Error) => reply(e instanceof OpError ? 404 : 500, { error: e.message.split('\n')[0] }));
      return;
    }
    reply(404, { error: 'not found' });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => {
      if (process.platform !== 'win32') fs.chmodSync(socket, 0o660);
      resolve(server);
    });
  });
}
