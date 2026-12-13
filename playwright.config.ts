import { defineConfig } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'

const baseURL = 'http://localhost:8787'
// Workers reload the config and inherit this one-run secret from the test runner.
const secret = (process.env.PLAYWRIGHT_LOCAL_SECRET ??= randomBytes(32).toString('base64url'))

export default defineConfig({
  testDir: './tests',
  testMatch: 'browser.spec.ts',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL,
    browserName: 'chromium',
    viewport: { width: 1440, height: 960 },
    launchOptions: existsSync('/usr/bin/chromium') ? { executablePath: '/usr/bin/chromium' } : {},
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
  webServer: {
    command: process.env.LIVE_DOCS === '1' ? 'node --use-env-proxy scripts/local.mjs' : 'pnpm dev',
    url: baseURL + '/api/session',
    timeout: 180_000,
    reuseExistingServer: false,
    env: { LOCAL_FIXTURE: process.env.LIVE_DOCS === '1' ? '0' : '1', BOOTSTRAP_SECRET: secret },
  },
})
