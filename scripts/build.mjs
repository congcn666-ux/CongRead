import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const buildRoot = path.join(projectRoot, '.vite')
const sourcemap = process.env.CONGREAD_SOURCEMAP === '1'

await build({
  configFile: false,
  build: {
    emptyOutDir: true,
    outDir: path.join(buildRoot, 'build'),
    sourcemap,
    ssr: path.join(projectRoot, 'src/main/app.ts'),
    rollupOptions: {
      external: ['electron', 'iconv-lite'],
      output: { format: 'cjs', entryFileNames: 'main.js' },
    },
  },
  define: {
    CONGREAD_STABLE_RELEASE: 'null',
    MAIN_WINDOW_VITE_DEV_SERVER_URL: 'undefined',
    MAIN_WINDOW_VITE_NAME: JSON.stringify('main_window'),
  },
})

await build({
  configFile: false,
  build: {
    emptyOutDir: false,
    outDir: path.join(buildRoot, 'build'),
    sourcemap,
    ssr: path.join(projectRoot, 'src/main/services/search/worker-entry.ts'),
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'search-worker.js' } },
  },
})

await build({
  configFile: false,
  build: {
    emptyOutDir: false,
    outDir: path.join(buildRoot, 'build'),
    sourcemap,
    ssr: path.join(projectRoot, 'src/main/services/search/query-worker-entry.ts'),
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'query-worker.js' } },
  },
})

await build({
  configFile: false,
  build: {
    emptyOutDir: false,
    outDir: path.join(buildRoot, 'build'),
    sourcemap,
    ssr: path.join(projectRoot, 'src/main/services/chapters/worker-entry.ts'),
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'chapter-worker.js' } },
  },
})

await build({
  configFile: false,
  build: {
    emptyOutDir: false,
    outDir: path.join(buildRoot, 'build'),
    sourcemap,
    ssr: path.join(projectRoot, 'src/main/services/encoding-worker-entry.ts'),
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'encoding-worker.js' } },
  },
})

await build({
  configFile: false,
  build: {
    emptyOutDir: false,
    outDir: path.join(buildRoot, 'build'),
    sourcemap,
    ssr: path.join(projectRoot, 'src/preload/index.ts'),
    rollupOptions: {
      external: ['electron'],
      output: { format: 'cjs', entryFileNames: 'preload.js' },
    },
  },
})

await build({
  configFile: path.join(projectRoot, 'vite.renderer.config.ts'),
  build: { emptyOutDir: true },
})
