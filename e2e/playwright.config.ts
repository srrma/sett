import { defineConfig } from '@playwright/test';

/** `pnpm e2e` builds the dashboard, starts a throwaway Hearth on 18110 and runs these. */
export default defineConfig({
  testDir: '.',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  webServer: {
    command: 'bash scripts/e2e-server-go.sh',
    cwd: '..',
    url: 'http://127.0.0.1:18110/api/v1/health',
    reuseExistingServer: false,
    timeout: 90_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
  use: {
    baseURL: 'http://127.0.0.1:18110',
    channel: 'chrome',
    headless: true,
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
  },
});
