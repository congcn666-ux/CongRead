import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.{test,spec}.{ts,tsx}'],
    exclude: ['tests/e2e/**'],
    // SQLite/FTS fixtures do substantial disk work; unlimited CPU-sized concurrency starves them.
    maxWorkers: 4,
    // GitHub Windows runners are slower than a local disk; keep hangs bounded without failing healthy CI work.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      reporter: ['text', 'html'],
    },
  },
})

