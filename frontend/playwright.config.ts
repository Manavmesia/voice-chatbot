import { defineConfig, devices } from '@playwright/test';

const PORT = 3217; // Not 3000, so a running dev server is left alone.

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  use: { baseURL: `http://localhost:${PORT}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // The same standalone server the Docker image runs.
    command: `npm run build && cp -r public .next/standalone/ && cp -r .next/static .next/standalone/.next/ && PORT=${PORT} node .next/standalone/server.js`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
