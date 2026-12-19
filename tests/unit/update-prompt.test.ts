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
  it('只有可用更新才会进入待确认，确认后不下载，取消后结束', () => {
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
    const confirmed = prompt.decide('confirm')
    expect(confirmed.status.phase).toBe('awaiting-download')
    expect(confirmed.consented).toBe(true)
    expect(confirmed.revision).toBe(2)
    expect(prompt.decide('confirm').revision).toBe(2)
    expect(prompt.offer({ state: 'current', currentVersion: '1.2.0', release: null, error: null })).toEqual(confirmed)
    const cancelled = prompt.decide('cancel')
    expect(cancelled).toMatchObject({
      consented: false, release: null,
      status: { phase: 'cancelled', receivedBytes: 0, totalBytes: 42, error: 'CANCELLED' },
    })
    expect(() => prompt.decide('confirm')).toThrow(AppError)
    expect(network).not.toHaveBeenCalled()
  })

  it('再次发现更新需要重新确认', () => {
    const { prompt } = notes()
    prompt.offer(available)
    prompt.decide('confirm')
    const again = prompt.offer(available)
    expect(again.consented).toBe(false)
    expect(again.status.phase).toBe('awaiting-download')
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
})
