import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { SERVER_SECRET } from './e2e/helpers';

// Browser tests of the real app: the built server with an empty data folder.
// Run `npm run build` at the repo root first.
// E2E_PORT: a different port lets two runs work side by side (give each its own --output too).
const PORT = Number(process.env.E2E_PORT ?? 3131);
// Workers load this file again; the env value keeps one folder for the whole run.
process.env.E2E_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'reverb-e2e-'));

export default defineConfig({
  testDir: './e2e',
  // One server and one user for all tests; each test makes its own stack.
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  globalSetup: './e2e/global-setup.ts',
  use: {
    baseURL: `http://localhost:${PORT}`,
    storageState: `e2e/.auth/admin-${PORT}.json`,
    trace: 'retain-on-failure',
  },
  // A test runs at both sizes. Tag it '@once' when the size makes no difference to what it checks:
  // then it runs at the phone size only.
  projects: [
    { name: 'phone', use: { ...devices['Pixel 7'], browserName: 'chromium' } },
    { name: 'desktop', use: { ...devices['Desktop Chrome'] }, grepInvert: /@once/ },
  ],
  webServer: {
    // The AI provider is replaced: see e2e/fake-ai.mjs.
    command: 'node --import ./e2e/fake-ai.mjs ../server/dist/index.js',
    url: `http://localhost:${PORT}/api/health`,
    reuseExistingServer: false,
    env: {
      PORT: String(PORT),
      APP_URL: `http://localhost:${PORT}`,
      DATA_DIR: process.env.E2E_DATA_DIR,
      REVERB_SECRET: SERVER_SECRET,
    },
  },
});
