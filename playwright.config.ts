import { defineConfig } from '@playwright/test'

if (!process.env.CONGREAD_SYSTEM_LOCALE) {
  process.env.CONGREAD_SYSTEM_LOCALE = 'zh-CN'
}

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  retries: 0,
  workers: 1,
  reporter: process.env.CONGREAD_DESKTOP_REPORT
    ? [['./tests/e2e/desktop-reporter.ts', { file: process.env.CONGREAD_DESKTOP_REPORT }]]
    : 'list',
  use: { trace: 'retain-on-failure' },
})
