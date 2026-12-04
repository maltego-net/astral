// npm run e2e:browser — робот-браузер (6.2) на настоящем Chromium и тестовых сайтах.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['apps/*/test/**/*.chromium.test.ts'], testTimeout: 60_000, hookTimeout: 60_000, fileParallelism: false },
});
