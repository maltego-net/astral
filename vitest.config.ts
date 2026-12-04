import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'scripts/test/**/*.test.ts'],
    // настоящий Chromium (робот-браузер 6.2) — отдельно: npm run e2e:browser
    exclude: [...configDefaults.exclude, '**/*.chromium.test.ts'],
    // тесты с git и дочерними процессами под полной параллельной нагрузкой на Windows не укладываются в 5 с по умолчанию
    testTimeout: 20_000,
  },
});
