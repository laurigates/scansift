import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// Not the app's own port: these tests must never drive a server that could
// reach a real scanner.
const port = Number(process.env.E2E_PORT ?? 3100);

// Playwright loads this file again in each worker, which inherits these values.
process.env.E2E_SCANNER_PORT ??= String(port + 1);
process.env.E2E_OUTPUT_DIR ??= mkdtempSync(join(tmpdir(), 'scansift-e2e-'));

export default defineConfig({
  testDir: './tests/e2e',
  // The server holds one workflow state, so tests run one at a time.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  timeout: 60_000,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      // The installed Google Chrome, so no browser download is needed.
      use: { ...devices['Desktop Chrome'], channel: 'chrome' },
    },
    {
      name: 'Mobile Chrome',
      use: { ...devices['Pixel 5'], channel: 'chrome' },
    },
    {
      // Needs `bunx playwright install webkit`.
      name: 'Mobile Safari',
      use: { ...devices['iPhone 13'] },
    },
  ],
  webServer: {
    // A development build of the client: a production React prints no warnings.
    // It replaces dist/client, so run `bun run build` again before `start`.
    command: 'NODE_ENV=development bun run build:client && bun tests/e2e/server.ts',
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      PORT: String(port),
      DB_PATH: ':memory:',
      OUTPUT_DIR: process.env.E2E_OUTPUT_DIR,
      E2E_SCANNER_PORT: process.env.E2E_SCANNER_PORT,
    },
  },
});
