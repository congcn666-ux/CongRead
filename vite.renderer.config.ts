import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { defineConfig } from 'vite'
import { hardenProductionCsp } from './src/main/security/window-guards'

export default defineConfig({
  root: path.resolve(__dirname, 'src/renderer'),
  base: './',
  plugins: [react(), {
    name: 'congread-pdf-license',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset', fileName: 'licenses/pdfjs-dist.txt',
        source: readFileSync(path.resolve(__dirname, 'node_modules/pdfjs-dist/LICENSE')),
      })
    },
  }, {
    name: 'congread-production-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return hardenProductionCsp(html)
    },
  }],
  // Forge's default relative outDir is resolved against this overridden renderer root.
  // Keep the result beside Main/Preload so the packaged archive actually contains it.
  build: {
    sourcemap: process.env.CONGREAD_SOURCEMAP === '1',
    outDir: path.resolve(__dirname, '.vite/renderer/main_window'),
    rollupOptions: {
      input: {
        index: path.resolve(__dirname, 'src/renderer/index.html'),
        'pdf-engine': path.resolve(__dirname, 'src/renderer/features/pdf/engine.ts'),
      },
      preserveEntrySignatures: 'strict',
      output: { entryFileNames: chunk => chunk.name === 'pdf-engine' ? 'pdf-engine.js' : 'assets/[name]-[hash].js' },
    },
  },
})
