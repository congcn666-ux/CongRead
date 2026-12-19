// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { validateV1IpcResponse } from '../../src/shared/validation'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import {
  DEFAULT_UPDATE_SETTINGS,
  isUpdateCheckResult,
  isUpdateDownloadStatus,
  isUpdatePromptSnapshot,
  isUpdateSettings,
  MAX_UPDATE_BYTES,
  MAX_UPDATE_SUMMARY_LENGTH,
} from '../../src/shared/updates'

const release = { version: '1.2.0', summary: '修复续读。', bytes: 42 }
const available = { state: 'available', currentVersion: '0.2.0', release, error: null }

describe('更新契约', () => {
  it('默认开启启动后检查，并拒绝额外字段', () => {
    expect(DEFAULT_UPDATE_SETTINGS).toEqual({ checkOnStartup: true })
    expect(isUpdateSettings({ checkOnStartup: false })).toBe(true)
    expect(isUpdateSettings({ checkOnStartup: true, feed: 'https://updates.example.invalid' })).toBe(false)
  })

  it('有更新必须高于当前版本，并携带纯文本摘要和大小', () => {
    expect(isUpdateCheckResult(available)).toBe(true)
    expect(isUpdateCheckResult({ ...available, currentVersion: '1.2.0' })).toBe(false)
    expect(isUpdateCheckResult({ ...available, currentVersion: '1.3.0' })).toBe(false)
    expect(isUpdateCheckResult({ ...available, release: { ...release, version: '1.2.0-rc' } })).toBe(false)
    expect(isUpdateCheckResult({ ...available, release: { ...release, summary: '  ' } })).toBe(false)
    expect(isUpdateCheckResult({ ...available, release: { ...release, summary: '第一行\n第二行' } })).toBe(false)
    expect(isUpdateCheckResult({
      ...available, release: { ...release, summary: '字'.repeat(MAX_UPDATE_SUMMARY_LENGTH + 1) },
    })).toBe(false)
    expect(isUpdateCheckResult({ ...available, release: { ...release, bytes: 0 } })).toBe(false)
    expect(isUpdateCheckResult({ ...available, release: { ...release, bytes: MAX_UPDATE_BYTES + 1 } })).toBe(false)
    expect(isUpdateCheckResult({ ...available, release: { ...release, summary: '\u200B' } })).toBe(false)
  })

  it('禁用和已最新不携带发布信息，失败使用稳定错误码', () => {
    expect(isUpdateCheckResult({ state: 'disabled', currentVersion: '0.2.0', release: null, error: null })).toBe(true)
    expect(isUpdateCheckResult({ state: 'current', currentVersion: '1.0.0', release: null, error: null })).toBe(true)
    expect(isUpdateCheckResult({ state: 'disabled', currentVersion: '0.2.0', release: null, error: 'OFFLINE' })).toBe(false)
    expect(isUpdateCheckResult({ state: 'failed', currentVersion: '1.0.0', release: null, error: 'OFFLINE' })).toBe(true)
    expect(isUpdateCheckResult({ state: 'failed', currentVersion: '1.0.0', release: null, error: 'CANCELLED' })).toBe(false)
    expect(isUpdateCheckResult({ state: 'failed', currentVersion: '1.0.0', release: null, error: 'DOWNLOAD_INTERRUPTED' })).toBe(false)
    expect(isUpdateCheckResult({ state: 'failed', currentVersion: '1.0.0', release: null, error: 'NETWORK' })).toBe(false)
    expect(isUpdateCheckResult({ state: 'failed', currentVersion: '1.0.0', release, error: 'OFFLINE' })).toBe(false)
  })

  it('下载阶段保持进度、确认和取消边界', () => {
    expect(isUpdateDownloadStatus({ phase: 'idle', receivedBytes: 0, totalBytes: null, error: null })).toBe(true)
    expect(isUpdateDownloadStatus({ phase: 'awaiting-download', receivedBytes: 0, totalBytes: 42, error: null })).toBe(true)
    expect(isUpdateDownloadStatus({ phase: 'downloading', receivedBytes: 7, totalBytes: 42, error: null })).toBe(true)
    expect(isUpdateDownloadStatus({ phase: 'downloading', receivedBytes: 42, totalBytes: 42, error: null })).toBe(false)
    expect(isUpdateDownloadStatus({ phase: 'awaiting-install', receivedBytes: 42, totalBytes: 42, error: null })).toBe(true)
    expect(isUpdateDownloadStatus({ phase: 'installing', receivedBytes: 42, totalBytes: 42, error: null })).toBe(true)
    expect(isUpdateDownloadStatus({ phase: 'failed', receivedBytes: 7, totalBytes: 42, error: 'DOWNLOAD_INTERRUPTED' })).toBe(true)
    expect(isUpdateDownloadStatus({ phase: 'failed', receivedBytes: 7, totalBytes: 42, error: 'CANCELLED' })).toBe(false)
    expect(isUpdateDownloadStatus({ phase: 'cancelled', receivedBytes: 7, totalBytes: 42, error: 'CANCELLED' })).toBe(true)
    expect(isUpdateDownloadStatus({ phase: 'cancelled', receivedBytes: 7, totalBytes: null, error: 'CANCELLED' })).toBe(false)
    expect(isUpdateDownloadStatus({ phase: 'failed', receivedBytes: 7, totalBytes: null, error: 'OFFLINE' })).toBe(false)
    expect(isUpdateDownloadStatus({ phase: 'cancelled', receivedBytes: 0, totalBytes: null, error: 'CANCELLED' })).toBe(true)
    expect(isUpdateDownloadStatus({ phase: 'downloading', receivedBytes: 50, totalBytes: 42, error: null })).toBe(false)
    const base = { revision: 1, consented: true, release, status: { phase: 'downloading' as const, receivedBytes: 0, totalBytes: 42, error: null } }
    expect(isUpdatePromptSnapshot(base)).toBe(true)
    expect(isUpdatePromptSnapshot({
      ...base, status: { phase: 'awaiting-install', receivedBytes: 42, totalBytes: 42, error: null },
    })).toBe(true)
    expect(isUpdatePromptSnapshot({
      ...base, status: { phase: 'installing', receivedBytes: 42, totalBytes: 42, error: null },
    })).toBe(true)
    expect(isUpdatePromptSnapshot({
      ...base, consented: false, status: { phase: 'installing', receivedBytes: 42, totalBytes: 42, error: null },
    })).toBe(false)
    expect(isUpdatePromptSnapshot({
      revision: 2, consented: false, release: null,
      status: { phase: 'failed', receivedBytes: 0, totalBytes: 42, error: 'PACKAGE_REJECTED' },
    })).toBe(true)
    expect(isUpdatePromptSnapshot({ ...base, consented: false })).toBe(false)
  })

  it('检查响应走同一契约', () => {
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.updates.check, { ok: true, value: available })).toBe(true)
    expect(validateV1IpcResponse(V1_IPC_CHANNELS.updates.check, {
      ok: true, value: { state: 'current', currentVersion: '1.0.0', release: null, error: null },
    })).toBe(true)
  })
})
