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
    coverage: {
      reporter: ['text', 'html'],
    },
  },
})

