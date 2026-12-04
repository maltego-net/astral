// npm run test:ui (шаг 4.7): раскладка, касания, тексты, доступность и скриншоты на демо-данных — без оркестратора.
// WebKit — не настоящий iOS Safari: ручной прогон docs/qa/4.7-iphone.md он не заменяет.
import { defineConfig, devices } from '@playwright/test';

// WebKit на Windows подхватывает чужие zlib1.dll / ICU из папок Git в PATH и падает при запуске — их убираем
const cleanPath = (process.env.PATH ?? '').split(';').filter((p) => !/[\\/]Git[\\/](usr|mingw64|bin)/i.test(p)).join(';');
const useWebkit = process.env.KITYZ_WEBKIT === '1';
const webkit = { launchOptions: { env: { ...process.env, PATH: cleanPath } } };
// проверка зависимостей хоста на Windows ошибается: «не находит» DLL, которые лежат рядом с WebKit (сам он запускается)
if (process.platform === 'win32') process.env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS ??= '1';

export default defineConfig({
  testDir: 'apps/web/e2e',
  fullyParallel: true,
  reporter: [['list']],
  snapshotPathTemplate: 'docs/screenshots/4.7/{arg}-{projectName}{ext}',
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled' } },
  use: { baseURL: 'http://127.0.0.1:5173' },
  webServer: { command: 'npm run dev -w apps/web', url: 'http://127.0.0.1:5173', reuseExistingServer: true, timeout: 120_000 },
  projects: [
    // на этом Windows WebKit падает при запуске (0xC0E90002 — система не даёт загрузить его DLL): по умолчанию iPhone
    // эмулирует Chromium (размер, DPR 3, касания); KITYZ_WEBKIT=1 — настоящий движок WebKit, где он запускается (macOS, CI)
    { name: 'iphone', use: { ...devices['iPhone 15'], ...(useWebkit ? webkit : { browserName: 'chromium' as const }) } },
    { name: 'iphone-se', use: { ...devices['iPhone SE'], ...(useWebkit ? webkit : { browserName: 'chromium' as const }) } },
    { name: 'chromium-desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
  ],
});
