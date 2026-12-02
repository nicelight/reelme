import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  outputDir: './test-results',
  use: { browserName: 'chromium', channel: 'chromium', headless: true },
});
