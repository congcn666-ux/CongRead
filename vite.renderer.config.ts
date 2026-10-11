import react from '@vitejs/plugin-react'
import path from 'node:path'
import { defineConfig } from 'vite'

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer'),
  base: './',
  plugins: [react()],
  // Forge's default relative outDir is resolved against this overridden renderer root.
  // Keep the result beside Main/Preload so the packaged archive actually contains it.
  build: { sourcemap: true, outDir: path.resolve(__dirname, '.vite/renderer/main_window') },
})
