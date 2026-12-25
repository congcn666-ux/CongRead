import { describe, expect, it } from 'vitest'
import mainConfig from '../../vite.main.config'
import preloadConfig from '../../vite.preload.config'
import workerConfig from '../../vite.search-worker.config'
import queryWorkerConfig from '../../vite.query-worker.config'
import encodingWorkerConfig from '../../vite.encoding-worker.config'
import rendererConfig from '../../vite.renderer.config'
import testConfig from '../../vitest.config'
import { readFileSync } from 'node:fs'
import path from 'node:path'

function entryFileName(config: typeof mainConfig): unknown {
  const output = config.build?.rollupOptions?.output
  if (!output || Array.isArray(output)) return undefined
  return output.entryFileNames
}

describe('Electron 构建入口', () => {
  it('应用版本和锁文件根包版本一致', () => {
    const manifest = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8'))
    const lock = JSON.parse(readFileSync(path.resolve('package-lock.json'), 'utf8'))
    expect(lock.version).toBe(manifest.version)
    expect(lock.packages[''].version).toBe(manifest.version)
    expect(manifest.version).toBe('0.5.2')
    expect(manifest.license).toBe('SEE LICENSE IN LICENSE')
    expect(lock.packages[''].license).toBe('SEE LICENSE IN LICENSE')
    const license = readFileSync(path.resolve('LICENSE'), 'utf8')
    expect(license).toContain('SPDX-License-Identifier: LicenseRef-MITNC-1.0')
    expect(license).toContain('NO CLAUDE EXCLUSION')
  })
  it('Windows 打包使用仓库内的应用图标，并保留独立的开发版 DEV 图标', () => {
    const forge = readFileSync(path.resolve('forge.config.ts'), 'utf8')
    expect(forge).toContain("icon: resolve('assets/icon.ico')")
    expect(forge).toContain("setupIcon: resolve('assets/icon.ico')")
    expect(readFileSync(path.resolve('src/main/app.ts'), 'utf8')).toContain('icon: resolveAppIcon()')
    const releaseIcon = readFileSync(path.resolve('assets/icon.ico'))
    const devIcon = readFileSync(path.resolve('assets/icon-dev.ico'))
    expect(devIcon.equals(releaseIcon)).toBe(false)
  })
  it('完整回归限制测试进程并发，避免大索引夹具互相挤占资源', () => {
    expect(testConfig.test?.maxWorkers).toBe(4)
    expect(testConfig.test?.testTimeout).toBe(30_000)
    expect(testConfig.test?.hookTimeout).toBe(30_000)
  })
  it('Renderer 输出与 Main 的打包加载位置一致，不落入源码目录', () => {
    expect(rendererConfig.root).toBe(path.resolve('src/renderer'))
    expect(rendererConfig.base).toBe('./')
    expect(rendererConfig.build?.outDir).toBe(path.resolve('.vite/renderer/main_window'))
    expect(path.isAbsolute(rendererConfig.build?.outDir ?? '')).toBe(true)
  })
  it('生成 package.json 所引用的主进程文件', () => {
    expect(entryFileName(mainConfig)).toBe('main.js')
  })

  it('生成 BrowserWindow 所引用的预加载文件', () => {
    expect(entryFileName(preloadConfig)).toBe('preload.js')
  })
  it('Forge 和独立构建均生成真实索引线程入口', () => {
    expect(entryFileName(workerConfig)).toBe('search-worker.js')
    const forge = readFileSync(path.resolve('forge.config.ts'), 'utf8')
    expect(forge).toContain("entry: 'src/main/services/search/worker-entry.ts', config: 'vite.search-worker.config.ts'")
    const standalone = readFileSync(path.resolve('scripts/build.mjs'), 'utf8')
    expect(standalone).toContain("ssr: path.join(projectRoot, 'src/main/services/search/worker-entry.ts')")
    expect(standalone).toContain("entryFileNames: 'search-worker.js'")
  })
  it('Forge 和独立构建均输出隔离查询线程，不与索引入口覆盖', () => {
    expect(entryFileName(queryWorkerConfig)).toBe('query-worker.js')
    const forge = readFileSync(path.resolve('forge.config.ts'), 'utf8')
    expect(forge).toContain("entry: 'src/main/services/search/query-worker-entry.ts', config: 'vite.query-worker.config.ts'")
    const standalone = readFileSync(path.resolve('scripts/build.mjs'), 'utf8')
    expect(standalone).toContain("ssr: path.join(projectRoot, 'src/main/services/search/query-worker-entry.ts')")
    expect(standalone).toContain("entryFileNames: 'query-worker.js'")
  })
  it('Forge 和独立构建均生成编码定位线程入口', () => {
    expect(entryFileName(encodingWorkerConfig)).toBe('encoding-worker.js')
    const forge = readFileSync(path.resolve('forge.config.ts'), 'utf8')
    expect(forge).toContain("entry: 'src/main/services/encoding-worker-entry.ts', config: 'vite.encoding-worker.config.ts'")
    const standalone = readFileSync(path.resolve('scripts/build.mjs'), 'utf8')
    expect(standalone).toContain("ssr: path.join(projectRoot, 'src/main/services/encoding-worker-entry.ts')")
    expect(standalone).toContain("entryFileNames: 'encoding-worker.js'")
  })
})
