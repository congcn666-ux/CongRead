import { describe, expect, it } from 'vitest'
import mainConfig from '../../vite.main.config'
import preloadConfig from '../../vite.preload.config'

function entryFileName(config: typeof mainConfig): unknown {
  const output = config.build?.rollupOptions?.output
  if (!output || Array.isArray(output)) return undefined
  return output.entryFileNames
}

describe('Electron 构建入口', () => {
  it('生成 package.json 所引用的主进程文件', () => {
    expect(entryFileName(mainConfig)).toBe('main.js')
  })

  it('生成 BrowserWindow 所引用的预加载文件', () => {
    expect(entryFileName(preloadConfig)).toBe('preload.js')
  })
})
