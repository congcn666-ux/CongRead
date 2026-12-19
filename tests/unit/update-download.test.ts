// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadVerifiedPackage, type UpdatePackagePlan } from '../../src/main/services/updates/download'

const bytes = Uint8Array.of(1, 2, 3, 4)
const sha256 = createHash('sha256').update(bytes).digest('hex')
const signerSha256 = 'A'.repeat(64)
const feed = 'https://updates.example.invalid/congread/stable/win32/x64/'
const installerUrl = `${feed}CongRead-1.2.0-win32-x64-Setup.exe`

function plan(overrides: Partial<UpdatePackagePlan> = {}): UpdatePackagePlan {
  return { version: '1.2.0', bytes: bytes.byteLength, sha256, signerSha256, feed: null, installer: bytes, ...overrides }
}

describe('更新包下载校验', () => {
  let parent = ''

  afterEach(async () => {
    vi.unstubAllGlobals()
    if (parent) await rm(parent, { recursive: true, force: true })
    parent = ''
  })

  async function directory(): Promise<string> {
    parent = await mkdtemp(join(tmpdir(), 'congread-update-test-'))
    return parent
  }

  it('模拟字节校验通过后保留临时包，且不访问网络', async () => {
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const directoryPath = await directory()
    const saved = await downloadVerifiedPackage(plan(), {
      signal: AbortSignal.timeout(1_000), directory: directoryPath, verifySignature: async () => true,
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    expect(await readFile(saved.file)).toEqual(Buffer.from(bytes))
    expect(saved.file.endsWith('CongRead-1.2.0-win32-x64-Setup.exe')).toBe(true)
    expect(network).not.toHaveBeenCalled()
  })

  it('摘要或签名不符时删除临时包', async () => {
    const directoryPath = await directory()
    const options = { signal: AbortSignal.timeout(1_000), directory: directoryPath, verifySignature: async () => true }
    await expect(downloadVerifiedPackage(plan({ sha256: 'b'.repeat(64) }), options)).resolves.toEqual({
      ok: false, error: 'PACKAGE_REJECTED',
    })
    await expect(downloadVerifiedPackage(plan(), { ...options, verifySignature: async () => false })).resolves.toEqual({
      ok: false, error: 'SIGNATURE_REJECTED',
    })
    expect(await readdir(directoryPath)).toEqual([])
  })

  it('只从固定 HTTPS 路径下载，重定向和跨源都不保留文件', async () => {
    const directoryPath = await directory()
    const fetchPackage = vi.fn(async (url: string) => {
      expect(url).toBe(installerUrl)
      return { status: 302, body: null, error: 'PACKAGE_REJECTED' as const }
    })
    await expect(downloadVerifiedPackage(plan({ feed, installer: undefined }), {
      signal: AbortSignal.timeout(1_000), directory: directoryPath, fetchPackage, verifySignature: async () => true,
    })).resolves.toEqual({ ok: false, error: 'PACKAGE_REJECTED' })
    expect(fetchPackage).toHaveBeenCalledOnce()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/pkg.exe' } })))
    await expect(downloadVerifiedPackage(plan({ feed, installer: undefined }), {
      signal: AbortSignal.timeout(1_000), directory: directoryPath, verifySignature: async () => { throw new Error('不应验签') },
    })).resolves.toEqual({ ok: false, error: 'PACKAGE_REJECTED' })
    await expect(downloadVerifiedPackage(plan({ feed: 'http://updates.example.invalid/congread/stable/win32/x64/', installer: undefined }), {
      signal: AbortSignal.timeout(1_000), directory: directoryPath, verifySignature: async () => true,
    })).resolves.toEqual({ ok: false, error: 'PACKAGE_REJECTED' })
    await expect(downloadVerifiedPackage(plan({ feed: 'https://updates.example.invalid/other/', installer: undefined }), {
      signal: AbortSignal.timeout(1_000), directory: directoryPath, verifySignature: async () => true,
    })).resolves.toEqual({ ok: false, error: 'PACKAGE_REJECTED' })
    expect(await readdir(directoryPath)).toEqual([])
  })

  it('匹配的 HTTPS 包在签名通过后保留', async () => {
    const directoryPath = await directory()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(installerUrl)
      expect(init.redirect).toBe('manual')
      return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.byteLength) } })
    }))
    const saved = await downloadVerifiedPackage(plan({ feed, installer: undefined }), {
      signal: AbortSignal.timeout(1_000), directory: directoryPath, verifySignature: async (file, signer) => {
        expect(signer).toBe(signerSha256)
        expect(await readFile(file)).toEqual(Buffer.from(bytes))
        return true
      },
    })
    expect(saved.ok).toBe(true)
  })
})
