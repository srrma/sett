import { defineConfig } from '@playwright/test';

/**
 * The same smoke suite, run against an already-running Hearth (the Go server
 * during the rewrite) instead of starting the TypeScript one:
 *
 *   HEARTH_DATA_DIR=… go run ./cmd/hearth &
 *   pnpm exec playwright test -c e2e/playwright.go.config.ts
 */
export default defineConfig({
  testDir: '.',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:18110',
    channel: 'chrome',
    headless: true,
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
  },
});
