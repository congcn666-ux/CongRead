import { defineConfig } from 'vite'
import { windowsRelease } from './scripts/windows-release'
import { version } from './package.json'

export default defineConfig({
  define: {
    CONGREAD_STABLE_RELEASE: JSON.stringify(windowsRelease(process.env, version)?.policy ?? null),
  },
  build: {
    sourcemap: process.env.CONGREAD_SOURCEMAP === '1',
    rollupOptions: {
      output: { entryFileNames: 'main.js' },
    },
  },
})
