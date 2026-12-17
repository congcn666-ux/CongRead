import type { ForgeConfig } from '@electron-forge/shared-types'
import { MakerSquirrel } from '@electron-forge/maker-squirrel'
import { MakerZIP } from '@electron-forge/maker-zip'
import { VitePlugin } from '@electron-forge/plugin-vite'

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    executableName: 'CongRead',
  },
  rebuildConfig: {},
  makers: [
    new MakerSquirrel({ name: 'CongRead' }),
    new MakerZIP({}, ['win32']),
  ],
  plugins: [
    new VitePlugin({
      build: [
        { entry: 'src/main/app.ts', config: 'vite.main.config.ts', target: 'main' },
        { entry: 'src/main/services/search/worker-entry.ts', config: 'vite.search-worker.config.ts', target: 'main' },
        { entry: 'src/main/services/search/query-worker-entry.ts', config: 'vite.query-worker.config.ts', target: 'main' },
        { entry: 'src/main/services/chapters/worker-entry.ts', config: 'vite.chapter-worker.config.ts', target: 'main' },
        { entry: 'src/main/services/encoding-worker-entry.ts', config: 'vite.encoding-worker.config.ts', target: 'main' },
        { entry: 'src/preload/index.ts', config: 'vite.preload.config.ts', target: 'preload' },
      ],
      renderer: [
        { name: 'main_window', config: 'vite.renderer.config.ts' },
      ],
    }),
  ],
}

export default config

