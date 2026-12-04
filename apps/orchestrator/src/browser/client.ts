// Клиент browserd (6.2): HTTP поверх unix-сокета. Тела команд не логируются (там мой ввод и тексты сообщений).
import http from 'node:http';

export interface Frame {
  jpeg: string;
  width: number;
  height: number;
}
export interface BrowserClient {
  call<T = Record<string, unknown>>(op: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  /** Кадры живого просмотра вкладки; возвращает «остановить». */
  cast(tab: string, onFrame: (f: Frame) => void, onEnd: () => void): () => void;
}

/** Ошибка команды: code от browserd (stale, commit, blocked, refused, no_tab, bad) или down — browserd не отвечает. */
export class BrowserError extends Error {
  code: string;
  kind: string | undefined;
  constructor(message: string, code: string, kind?: string) {
    super(message);
    this.code = code;
    this.kind = kind;
  }
}

export function socketClient(socketPath: string): BrowserClient {
  return {
    call<T>(op: Record<string, unknown>, timeoutMs = 90_000): Promise<T> {
      const body = JSON.stringify(op);
      return new Promise<T>((resolve, reject) => {
        const req = http.request({ socketPath, path: '/op', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: timeoutMs }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            let data: { error?: string; code?: string; kind?: string } = {};
            try {
              data = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof data;
            } catch {}
            if (res.statusCode === 200) resolve(data as T);
            else reject(new BrowserError(data.error ?? `browserd answered ${res.statusCode}`, data.code ?? 'error', data.kind));
          });
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', (e) => reject(new BrowserError(`the robot browser is not running (${e.message})`, 'down')));
        req.end(body);
      });
    },
    cast(tab, onFrame, onEnd) {
      let buf = '';
      const req = http.request({ socketPath, path: `/cast?tab=${encodeURIComponent(tab)}`, method: 'GET' }, (res) => {
        if (res.statusCode !== 200) return (res.resume(), onEnd());
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          buf += c;
          let i: number;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            try {
              onFrame(JSON.parse(line) as Frame);
            } catch {}
          }
        });
        res.on('end', onEnd);
      });
      req.on('error', onEnd);
      req.end();
      return () => req.destroy();
    },
  };
}
