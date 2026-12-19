// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { AppError } from '../../src/main/services/errors'
import { installUpdateChecks } from '../../src/main/services/updates/check'
import { createUpdatePrompt } from '../../src/main/services/updates/prompt'
import type { UpdateCheckResult, UpdatePromptSnapshot } from '../../src/shared/updates'

const release = { version: '1.2.0', summary: '修复续读。', bytes: 42 }
const available: UpdateCheckResult = { state: 'available', currentVersion: '0.2.0', release, error: null }
const manifest = JSON.stringify({
  ...release, sha256: 'a'.repeat(64), signerSha256: 'b'.repeat(64),
})

function notes() {
  const seen: UpdatePromptSnapshot[] = []
  const prompt = createUpdatePrompt()
  prompt.subscribe(snapshot => { seen.push(snapshot) })
  return { prompt, seen }
}

describe('更新下载确认', () => {
  it('只有可用更新才会进入待确认，没有安装包时确认不会下载', async () => {
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const { prompt, seen } = notes()
    expect(prompt.offer({ state: 'disabled', currentVersion: '0.2.0', release: null, error: null }).status.phase).toBe('idle')
    expect(seen).toEqual([])
    const offered = prompt.offer(available)
    expect(offered).toMatchObject({
      revision: 1, consented: false, release,
      status: { phase: 'awaiting-download', receivedBytes: 0, totalBytes: 42, error: null },
    })
    const confirmed = await prompt.decide('confirm')
    expect(confirmed.status.phase).toBe('awaiting-download')
    expect(confirmed.consented).toBe(true)
    expect(confirmed.revision).toBe(2)
    await expect(prompt.decide('confirm')).resolves.toMatchObject({ revision: 2 })
    expect(prompt.offer({ state: 'current', currentVersion: '1.2.0', release: null, error: null })).toEqual(confirmed)
    const cancelled = await prompt.decide('cancel')
    expect(cancelled).toMatchObject({
      consented: false, release: null,
      status: { phase: 'cancelled', receivedBytes: 0, totalBytes: 42, error: 'CANCELLED' },
    })
    await expect(prompt.decide('confirm')).rejects.toThrow(AppError)
    expect(network).not.toHaveBeenCalled()
  })

  it('再次发现更新需要重新确认', async () => {
    const { prompt } = notes()
    prompt.offer(available)
    await prompt.decide('confirm')
    const again = prompt.offer(available)
    expect(again.consented).toBe(false)
    expect(again.status.phase).toBe('awaiting-download')
  })

  it('确认后才下载，失败不进入待安装，取消会中止传输', async () => {
    const plan = {
      version: '1.2.0', bytes: 42, sha256: 'a'.repeat(64), signerSha256: 'B'.repeat(64), feed: null,
      installer: Uint8Array.of(7),
    }
    const rejected = vi.fn(async () => ({ ok: false as const, error: 'PACKAGE_REJECTED' as const }))
    const failing = createUpdatePrompt(rejected)
    failing.offer(available, plan)
    expect(rejected).not.toHaveBeenCalled()
    await expect(failing.decide('confirm')).resolves.toMatchObject({
      consented: false, release: null,
      status: { phase: 'failed', receivedBytes: 0, totalBytes: 42, error: 'PACKAGE_REJECTED' },
    })
    expect(rejected).toHaveBeenCalledOnce()

    let finish: (value: { ok: false; error: 'CANCELLED' }) => void = () => undefined
    const hanging = vi.fn((_plan: unknown, signal: AbortSignal) => new Promise<{ ok: false; error: 'CANCELLED' }>(resolve => {
      finish = resolve
      signal.addEventListener('abort', () => resolve({ ok: false, error: 'CANCELLED' }))
    }))
    const prompt = createUpdatePrompt(hanging)
    prompt.offer(available, plan)
    const pending = prompt.decide('confirm')
    await Promise.resolve()
    const cancelled = await prompt.decide('cancel')
    finish({ ok: false, error: 'CANCELLED' })
    await pending
    expect(cancelled.status.phase).toBe('cancelled')
    expect(hanging).toHaveBeenCalledOnce()
  })

  it('检查到可用更新时只推送提示', async () => {
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    vi.stubGlobal('CONGREAD_STABLE_RELEASE', null)
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined)
    const sent: unknown[] = []
    const installed = installUpdateChecks(
      { handle() { return undefined }, removeHandler() { return undefined } },
      { isPackaged: false, getVersion: () => '0.2.0' },
      () => ({ checkOnStartup: true }),
      { manifest },
      () => [{
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: (_channel, payload) => { sent.push(payload) } },
      }],
    )
    const skipped = installUpdateChecks(
      { handle() { return undefined }, removeHandler() { return undefined } },
      { isPackaged: false, getVersion: () => '0.2.0' },
      () => ({ checkOnStartup: false }),
      { manifest },
      () => [{
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: () => { throw new Error('不应推送') } },
      }],
    )
    await expect(skipped.check({ initiatedBy: 'startup' })).resolves.toMatchObject({ state: 'disabled' })
    await expect(installed.check({ initiatedBy: 'startup' })).resolves.toMatchObject({
      state: 'available', release,
    })
    expect(sent).toEqual([expect.objectContaining({
      consented: false,
      status: { phase: 'awaiting-download', receivedBytes: 0, totalBytes: 42, error: null },
    })])
    expect(network).not.toHaveBeenCalled()
    installed.dispose()
    skipped.dispose()
  })

  it('待安装后再次确认才保存快照，失败不进入安装且不替换当前版本', async () => {
    const plan = {
      version: '1.2.0', bytes: 42, sha256: 'a'.repeat(64), signerSha256: 'B'.repeat(64), feed: null,
      installer: Uint8Array.of(7),
    }
    const download = vi.fn(async () => ({ ok: true as const, file: 'kept-installer' }))
    const prepare = vi.fn(async (): Promise<string> => { throw new AppError('STORAGE_FAILED', '当前书库无法创建更新快照，已保留当前版本。') })
    const prompt = createUpdatePrompt(download, prepare)
    prompt.offer(available, plan)
    await expect(prompt.decide('install')).rejects.toThrow('当前没有已校验、可以安装的更新。')
    expect(prepare).not.toHaveBeenCalled()
    await prompt.decide('confirm')
    expect(prompt.snapshot().status.phase).toBe('awaiting-install')
    await expect(prompt.decide('install')).rejects.toThrow('当前书库无法创建更新快照，已保留当前版本。')
    expect(prompt.snapshot().status.phase).toBe('awaiting-install')
    expect(prompt.installSnapshot()).toBeNull()
    prepare.mockResolvedValue('update-snapshots/readable.sqlite')
    await expect(prompt.decide('install')).resolves.toMatchObject({
      consented: true, release,
      status: { phase: 'installing', receivedBytes: 42, totalBytes: 42, error: null },
    })
    expect(prompt.installSnapshot()).toBe('update-snapshots/readable.sqlite')
    expect(prompt.offer(available, plan).status.phase).toBe('installing')
    await expect(prompt.decide('install')).rejects.toThrow(AppError)
    expect(download).toHaveBeenCalledOnce()
  })

  it('下载过程报告未完成的进度', async () => {
    const plan = {
      version: '1.2.0', bytes: 42, sha256: 'a'.repeat(64), signerSha256: 'B'.repeat(64), feed: null,
      installer: Uint8Array.of(7),
    }
    const seen: number[] = []
    const prompt = createUpdatePrompt(async (_plan, _signal, onProgress) => {
      onProgress?.(20)
      return { ok: true, file: 'kept-installer' }
    })
    prompt.subscribe(snapshot => { if (snapshot.status.phase === 'downloading') seen.push(snapshot.status.receivedBytes) })
    prompt.offer(available, plan)
    await prompt.decide('confirm')
    expect(seen).toEqual([0, 20])
    expect(prompt.snapshot().status.phase).toBe('awaiting-install')
  })
})
