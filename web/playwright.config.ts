import { defineConfig } from '@playwright/test';

const port = Number(process.env.SYLUX_SMOKE_PORT ?? 4178);
const url = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests',
  timeout: 20_000,
  retries: 0,
  workers: 1,
  reporter: [['list'], ['json', { outputFile: '../evidence/poc/p6/smoke-results.json' }]],
  use: { baseURL: url, browserName: 'chromium', headless: true, viewport: { width: 1280, height: 900 } },
  webServer: {
    command: `npm run dev -- --host 127.0.0.1 --port ${port} --strictPort`,
    url,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
