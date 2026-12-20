import { defineConfig } from 'vite'

export default defineConfig({
  build: { sourcemap: process.env.CONGREAD_SOURCEMAP === '1', rollupOptions: { output: { entryFileNames: 'query-worker.js' } } },
})
