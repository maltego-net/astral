import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// dev: REST и живые обновления — на оркестратор; префикс /api оркестратор снимает сам
const target = `http://127.0.0.1:${process.env.PORT ?? 7420}`;
// версия сборки — в бандл: клиент сравнивает её с GET /version и предлагает обновиться
const commit = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'dev';
  }
})();
const version = (JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '0.0.0';

export default defineConfig({
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(version), __APP_COMMIT__: JSON.stringify(commit) },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target, ws: true }, '/ui': { target, ws: true } }, // ws у /api — живой просмотр робот-браузера (6.2)
  },
});
