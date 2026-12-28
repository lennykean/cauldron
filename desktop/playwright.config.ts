import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'test',
  globalSetup: './test/serve.ts',
  outputDir: 'node_modules/.cache/playwright',
  // Each test has an engine of its own in the page. Two of them are enough for a laptop.
  workers: 2,
  fullyParallel: true,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
});
