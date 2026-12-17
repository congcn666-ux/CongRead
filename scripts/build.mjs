import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { build } from 'vite'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const buildRoot = path.join(projectRoot, '.vite')

await build({
  configFile: false,
  build: {
    emptyOutDir: true,
    outDir: path.join(buildRoot, 'build'),
    sourcemap: true,
    ssr: path.join(projectRoot, 'src/main/app.ts'),
    rollupOptions: {
      external: ['electron', 'electron-squirrel-startup', 'iconv-lite'],
      output: { format: 'cjs', entryFileNames: 'main.js' },
    },
  },
  define: {
    MAIN_WINDOW_VITE_DEV_SERVER_URL: 'undefined',
    MAIN_WINDOW_VITE_NAME: JSON.stringify('main_window'),
  },
})

await build({
  configFile: false,
  build: {
    emptyOutDir: false,
    outDir: path.join(buildRoot, 'build'),
    sourcemap: true,
    ssr: path.join(projectRoot, 'src/main/services/search/worker-entry.ts'),
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'search-worker.js' } },
  },
})

await build({
  configFile: false,
  build: {
    emptyOutDir: false,
    outDir: path.join(buildRoot, 'build'),
    sourcemap: true,
    ssr: path.join(projectRoot, 'src/main/services/search/query-worker-entry.ts'),
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'query-worker.js' } },
  },
})

await build({
  configFile: false,
  build: {
    emptyOutDir: false,
    outDir: path.join(buildRoot, 'build'),
    sourcemap: true,
    ssr: path.join(projectRoot, 'src/main/services/chapters/worker-entry.ts'),
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'chapter-worker.js' } },
  },
})

await build({
  configFile: false,
  build: {
    emptyOutDir: false,
    outDir: path.join(buildRoot, 'build'),
    sourcemap: true,
    ssr: path.join(projectRoot, 'src/main/services/encoding-worker-entry.ts'),
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'encoding-worker.js' } },
  },
})

await build({
  configFile: false,
  build: {
    emptyOutDir: false,
    outDir: path.join(buildRoot, 'build'),
    sourcemap: true,
    ssr: path.join(projectRoot, 'src/preload/index.ts'),
    rollupOptions: {
      external: ['electron'],
      output: { format: 'cjs', entryFileNames: 'preload.js' },
    },
  },
})

await build({
  configFile: false,
  root: path.join(projectRoot, 'src/renderer'),
  base: './',
  plugins: [react()],
  build: {
    emptyOutDir: true,
    outDir: path.join(buildRoot, 'renderer/main_window'),
    sourcemap: true,
  },
})
