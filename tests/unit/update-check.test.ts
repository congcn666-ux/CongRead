// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { checkForAppUpdate, scheduleStartupUpdateCheck } from '../../src/main/services/updates/check'
import type { UpdateSource } from '../../src/main/services/updates/source'

const version = '0.2.0'
const manifest = JSON.stringify({
  version: '1.2.0', summary: '修复续读。', bytes: 42,
  sha256: 'a'.repeat(64), signerSha256: 'B'.repeat(64),
})
const settings = { checkOnStartup: true }
const disabled: UpdateSource = { kind: 'disabled' }
const stable: UpdateSource = { kind: 'stable', feed: 'https://updates.example.invalid/congread/stable/win32/x64/', signerSha256: 'B'.repeat(64) }

function check(overrides: Partial<Parameters<typeof checkForAppUpdate>[0]> = {}) {
  const fetchManifest = vi.fn(async () => ({ status: 200, body: manifest }))
  return {
    fetchManifest,
    run: checkForAppUpdate({
      initiatedBy: 'startup', currentVersion: version, settings,
      resolveSource: async () => disabled, fetchManifest, ...overrides,
    }),
  }
}

describe('延迟更新检查', () => {
  it('关闭启动检查时不解析更新源，用户检查仍会解析', async () => {
    const resolveSource = vi.fn(async () => disabled)
    const skipped = await checkForAppUpdate({
      initiatedBy: 'startup', currentVersion: version, settings: { checkOnStartup: false }, resolveSource,
    })
    expect(skipped).toEqual({ state: 'disabled', currentVersion: version, release: null, error: null })
    expect(resolveSource).not.toHaveBeenCalled()
    await checkForAppUpdate({
      initiatedBy: 'user', currentVersion: version, settings: { checkOnStartup: false }, resolveSource,
    })
    expect(resolveSource).toHaveBeenCalledOnce()
  })

  it('禁用源和模拟清单都不访问网络', async () => {
    const blocked = check()
    expect(await blocked.run).toMatchObject({ state: 'disabled', error: null })
    expect(blocked.fetchManifest).not.toHaveBeenCalled()
    const mocked = check({ resolveSource: async () => ({ kind: 'mock', data: { manifest } }) })
    expect(await mocked.run).toEqual({
      state: 'available', currentVersion: version, error: null,
      release: { version: '1.2.0', summary: '修复续读。', bytes: 42 },
    })
    expect(mocked.fetchManifest).not.toHaveBeenCalled()
  })

  it('相同或更低版本视为已最新，损坏清单和签名身份分别失败', async () => {
    const same = JSON.parse(manifest) as Record<string, unknown>
    expect(await check({
      currentVersion: '1.2.0',
      resolveSource: async () => ({ kind: 'mock', data: { manifest: JSON.stringify(same) } }),
    }).run).toMatchObject({ state: 'current', release: null, error: null })
    same.version = '1.0.0'
    expect(await check({
      currentVersion: '1.2.0',
      resolveSource: async () => ({ kind: 'mock', data: { manifest: JSON.stringify(same) } }),
    }).run).toMatchObject({ state: 'current' })
    expect(await check({ resolveSource: async () => ({ kind: 'mock', data: { manifest: '{' } }) }).run)
      .toMatchObject({ state: 'failed', error: 'MANIFEST_REJECTED' })
    expect(await check({
      resolveSource: async () => stable,
      fetchManifest: async () => ({ status: 200, body: manifest.replace('B'.repeat(64), 'C'.repeat(64)) }),
    }).run).toMatchObject({ state: 'failed', error: 'SIGNATURE_REJECTED' })
  })

  it('断网或重定向失败不影响返回，且调用方不必等待', async () => {
    expect(await check({
      resolveSource: async () => stable,
      fetchManifest: async () => { throw new Error('offline') },
    }).run).toMatchObject({ state: 'failed', error: 'OFFLINE' })
    expect(await check({
      resolveSource: async () => { throw new Error('offline') },
    }).run).toMatchObject({ state: 'failed', error: 'OFFLINE' })
    expect(await check({
      resolveSource: async () => stable,
      fetchManifest: async () => { throw Object.assign(new Error('redirect'), { code: 'MANIFEST_REJECTED' }) },
    }).run).toMatchObject({ state: 'failed', error: 'MANIFEST_REJECTED' })

    let started = false
    scheduleStartupUpdateCheck(() => { started = true; return Promise.reject(new Error('boom')) })
    expect(started).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(started).toBe(true)
  })
})
