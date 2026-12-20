// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveAppUpdateSource, selectUpdateSource } from '../../src/main/services/updates/source'
import { windowsRelease } from '../../scripts/windows-release'

const { verify, stat } = vi.hoisted(() => ({ verify: vi.fn(), stat: vi.fn() }))
vi.mock('../../src/main/services/updates/authenticode', () => ({ verifyWindowsSignature: verify }))
vi.mock('node:fs/promises', () => ({ stat }))

const version = '1.2.3'
const release = windowsRelease({
  CONGREAD_RELEASE_CHANNEL: 'stable',
  CONGREAD_UPDATE_ORIGIN: 'https://updates.example.invalid',
  CONGREAD_SIGNER_SHA1: 'A'.repeat(40),
  CONGREAD_SIGNER_SHA256: 'B'.repeat(64),
}, version)!.policy
const installed = {
  packaged: true, development: false, testing: false, platform: 'win32', arch: 'x64',
  executable: 'C:/CongRead/app-1.2.3/CongRead.exe', version, release,
}

describe('主进程更新源隔离', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('禁止网络请求') }))
    stat.mockResolvedValue({ isFile: () => true })
    verify.mockResolvedValue(true)
  })
  afterEach(() => {
    expect(fetch).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.resetAllMocks()
  })

  it.each([
    { packaged: false }, { development: true }, { testing: true }, { release: null },
    { platform: 'linux' }, { arch: 'arm64' }, { version: '1.2.3-rc' },
    { executable: 'C:/portable/CongRead.exe' }, { executable: 'C:/CongRead/app-1.2.3/electron.exe' },
    { version: '1.2.4' }, { release: { ...release, signerSha256: '' } },
    ...['http://updates.example.invalid', 'https://user@updates.example.invalid', 'https://updates.example.invalid/other']
      .map(origin => ({ release: { ...release, feed: origin + '/congread/stable/win32/x64/' } })),
  ])('排除不具备发布条件的构建 %j', async change => {
    expect(await selectUpdateSource({ ...installed, ...change })).toEqual({ kind: 'disabled' })
    expect(stat).not.toHaveBeenCalled()
    expect(verify).not.toHaveBeenCalled()
  })

  it('仅为已安装且签名与构建指纹匹配的稳定版提供固定源', async () => {
    vi.stubEnv('CONGREAD_UPDATE_ORIGIN', 'https://override.invalid')
    expect(await selectUpdateSource(installed)).toEqual({
      kind: 'stable', feed: release.feed, signerSha256: release.signerSha256,
    })
    expect(stat).toHaveBeenCalledWith('C:\\CongRead\\Update.exe')
    expect(verify).toHaveBeenCalledWith(installed.executable, release.signerSha256)
  })

  it('安装目录残缺、无签名、验签异常均保持离线', async () => {
    stat.mockRejectedValueOnce(new Error('missing')).mockResolvedValueOnce({ isFile: () => false })
    verify.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('unavailable'))
    for (let i = 0; i < 4; i++) expect(await selectUpdateSource(installed)).toEqual({ kind: 'disabled' })
    expect(verify).toHaveBeenCalledTimes(2)
  })

  it('模拟清单和安装包独立复制，不能携带网络地址或回退到生产源', async () => {
    const fixture = { manifest: '{}', installer: Uint8Array.of(42), feed: release.feed, kind: 'stable' }
    const source = await selectUpdateSource(installed, fixture)
    fixture.installer.fill(0)
    expect(source).toEqual({ kind: 'mock', data: { manifest: '{}', installer: Uint8Array.of(42) } })
    expect(verify).not.toHaveBeenCalled()
    expect(stat).not.toHaveBeenCalled()
  })

  it.each([
    { CONGREAD_E2E_MODE: '1' }, { NODE_ENV: 'test' }, { VITEST: 'true' }, { NODE_ENV: 'development' },
    { CONGREAD_APP_CHANNEL: 'dev' },
  ])('Electron 打包入口独立识别 %j，不受运行时源覆盖', async flag => {
    vi.stubGlobal('CONGREAD_STABLE_RELEASE', release)
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined)
    const env = { CONGREAD_UPDATE_ORIGIN: 'https://override.invalid', ...flag }
    const runtime = Object.create(process, {
      platform: { value: 'win32' }, arch: { value: 'x64' }, execPath: { value: installed.executable },
      env: { value: env },
    })
    vi.stubGlobal('process', runtime)
    const app = { isPackaged: true, getVersion: () => version }
    expect(await resolveAppUpdateSource(app)).toEqual({ kind: 'disabled' })
    expect(await resolveAppUpdateSource(app, { manifest: '{}' })).toMatchObject({ kind: 'mock' })
    expect(verify).not.toHaveBeenCalled()
    // All other conditions are identical. Only the environment flag should block this path.
    for (const key of Object.keys(flag)) Reflect.deleteProperty(env, key)
    expect(await resolveAppUpdateSource(app)).toMatchObject({ kind: 'stable', feed: release.feed })
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173')
    expect(await resolveAppUpdateSource(app)).toEqual({ kind: 'disabled' })
  })
})
