import type { ForgeConfig } from '@electron-forge/shared-types'
import { MakerSquirrel } from '@electron-forge/maker-squirrel'
import { MakerZIP } from '@electron-forge/maker-zip'
import { VitePlugin } from '@electron-forge/plugin-vite'
import { assertReleaseTarget, windowsRelease } from './scripts/windows-release'
import { version } from './package.json'
import { basename, join, resolve } from 'node:path'
import { verifyWindowsSignature } from './src/main/services/updates/authenticode'

const release = windowsRelease(process.env, version)
const setupExe = `CongRead-${version}-win32-x64-Setup.exe`

async function checkSignature(file: string) {
  if (!release || !await verifyWindowsSignature(file, release.policy.signerSha256)) {
    throw new Error('发布文件未通过签名、时间戳和发布者检查')
  }
}

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    executableName: 'CongRead',
    icon: resolve('assets/icon.ico'),
    extraResource: ['assets/icon.ico', 'assets/icon.png'],
    windowsSign: release?.windowsSign,
  },
  hooks: release ? {
    prePackage: async (_, platform, arch) => assertReleaseTarget(platform, arch),
    postPackage: async (_, result) => {
      assertReleaseTarget(result.platform, result.arch)
      if (!result.outputPaths.length) throw new Error('缺少应用目录')
      for (const dir of result.outputPaths) await checkSignature(join(dir, 'CongRead.exe'))
    },
    postMake: async (_, results) => {
      for (const result of results) assertReleaseTarget(result.platform, result.arch)
      const installers = results.flatMap(result => result.artifacts).filter(file => basename(file) === setupExe)
      if (installers.length !== 1) throw new Error('缺少唯一的稳定版安装包')
      await checkSignature(installers[0])
    },
  } : {},
  rebuildConfig: {},
  makers: [
    new MakerSquirrel({
      name: 'CongRead', authors: 'CongRead',
      setupIcon: resolve('assets/icon.ico'),
      ...(release && {
        signWithParams: release.installerSignParams,
        setupExe,
      }),
    }),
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

