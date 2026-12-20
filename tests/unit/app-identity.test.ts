// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyAppIdentity, resolveAppIconPath, resolveAppIdentity } from '../../src/main/app-identity'

const created: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  created.push(dir)
  return dir
}

afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

describe('开发版与正式版应用身份、窗口名和图标', () => {
  it('未打包、开发服务器或显式 dev 渠道解析为 CongRead Dev 与独立标识', () => {
    const expected = {
      channel: 'dev',
      appName: 'CongRead Dev',
      windowTitle: 'CongRead Dev',
      appUserModelId: 'com.congread.dev',
      iconFileName: 'icon-dev.ico',
    }
    expect(resolveAppIdentity({ isPackaged: false, env: {} })).toEqual(expected)
    expect(resolveAppIdentity({ isPackaged: true, devServerUrl: 'http://localhost:5173', env: {} })).toEqual(expected)
    expect(resolveAppIdentity({ isPackaged: true, env: { CONGREAD_APP_CHANNEL: 'dev' } })).toEqual(expected)
  })

  it('已打包且非开发渠道解析为正式版 CongRead 与 Squirrel 标识', () => {
    expect(resolveAppIdentity({ isPackaged: true, env: {} })).toEqual({
      channel: 'release',
      appName: 'CongRead',
      windowTitle: 'CongRead',
      appUserModelId: 'com.squirrel.CongRead.CongRead',
      iconFileName: 'icon.ico',
    })
  })

  it('按身份选择独立图标路径，且仓库内存在有效的 DEV 图标并与正式图标区分', () => {
    const root = tempDir('congread-icons-')
    const assetsDir = path.join(root, 'assets')
    mkdirSync(assetsDir, { recursive: true })
    const releaseIcon = path.join(assetsDir, 'icon.ico')
    const devIcon = path.join(assetsDir, 'icon-dev.ico')
    writeFileSync(releaseIcon, 'release')
    writeFileSync(devIcon, 'dev')

    const devIdentity = resolveAppIdentity({ isPackaged: false, env: {} })
    const releaseIdentity = resolveAppIdentity({ isPackaged: true, env: {} })

    expect(resolveAppIconPath(devIdentity, { resourcesPath: path.join(root, 'res'), appPath: root, mainDir: path.join(root, '.vite', 'build') }))
      .toBe(devIcon)
    expect(resolveAppIconPath(releaseIdentity, { resourcesPath: path.join(root, 'res'), appPath: root, mainDir: path.join(root, '.vite', 'build') }))
      .toBe(releaseIcon)

    const repoRelease = readFileSync(path.resolve('assets/icon.ico'))
    const repoDev = readFileSync(path.resolve('assets/icon-dev.ico'))
    const repoDevPng = readFileSync(path.resolve('assets/icon-dev.png'))
    expect(repoDev.subarray(0, 4)).toEqual(Buffer.from([0x00, 0x00, 0x01, 0x00]))
    expect(repoDevPng.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    expect(repoDev.equals(repoRelease)).toBe(false)
  })

  it('applyAppIdentity 设定应用名并在 Windows 上设置独立 AppUserModelId', () => {
    const devIdentity = resolveAppIdentity({ isPackaged: false, env: {} })
    const setName = vi.fn()
    const setAppUserModelId = vi.fn()

    applyAppIdentity({ setName, setAppUserModelId }, devIdentity, 'win32')
    expect(setName).toHaveBeenCalledWith('CongRead Dev')
    expect(setAppUserModelId).toHaveBeenCalledWith('com.congread.dev')

    setName.mockClear()
    setAppUserModelId.mockClear()
    applyAppIdentity({ setName, setAppUserModelId }, devIdentity, 'linux')
    expect(setName).toHaveBeenCalledWith('CongRead Dev')
    expect(setAppUserModelId).not.toHaveBeenCalled()
  })
})
