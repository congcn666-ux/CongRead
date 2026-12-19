import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UpdatePromptDialog } from '../../src/renderer/features/updates/UpdatePrompt'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import type { UpdatePromptSnapshot } from '../../src/shared/updates'

const release = { version: '1.2.0', summary: '修复续读。', bytes: 42 }
const idle: UpdatePromptSnapshot = {
  revision: 0, consented: false, release: null,
  status: { phase: 'idle', receivedBytes: 0, totalBytes: null, error: null },
}
const awaiting: UpdatePromptSnapshot = {
  revision: 1, consented: false, release,
  status: { phase: 'awaiting-download', receivedBytes: 0, totalBytes: 42, error: null },
}
const consented: UpdatePromptSnapshot = { ...awaiting, revision: 2, consented: true }
const cancelled: UpdatePromptSnapshot = {
  revision: 3, consented: false, release: null,
  status: { phase: 'cancelled', receivedBytes: 0, totalBytes: 42, error: 'CANCELLED' },
}

describe('更新提示对话框', () => {
  let listener: ((snapshot: UpdatePromptSnapshot) => void) | null = null
  const prompt = vi.fn(async () => ({ ok: true as const, value: idle }))
  const decide = vi.fn(async (request: { action: 'confirm' | 'cancel' | 'install' }) => ({
    ok: true as const,
    value: request.action === 'confirm' ? consented : request.action === 'install' ? {
      revision: 5, consented: true, release,
      status: { phase: 'installing' as const, receivedBytes: 42, totalBytes: 42, error: null },
    } : cancelled,
  }))
  const network = vi.fn()

  beforeEach(() => {
    listener = null
    prompt.mockClear()
    decide.mockClear()
    network.mockClear()
    HTMLDialogElement.prototype.showModal = function showModal() { this.open = true }
    HTMLDialogElement.prototype.close = function close() { this.open = false }
    window.congRead = {
      updates: {
        check: vi.fn(), prompt, decide,
        subscribe: (next: (snapshot: UpdatePromptSnapshot) => void) => {
          listener = next
          return () => { listener = null }
        },
      },
    } as unknown as CongReadApi
    vi.stubGlobal('fetch', network)
  })

  afterEach(() => { cleanup() })

  it('展示版本、摘要和大小；确认不传输，取消后关闭', async () => {
    render(<UpdatePromptDialog />)
    await waitFor(() => expect(prompt).toHaveBeenCalled())
    expect(screen.queryByRole('heading', { name: '发现版本 1.2.0' })).toBeNull()
    listener?.(awaiting)
    const dialog = await screen.findByRole('dialog', { name: '发现版本 1.2.0' })
    expect(dialog).toHaveProperty('open', true)
    expect(screen.getByText('修复续读。')).toBeTruthy()
    expect(screen.getByText('下载大小 42 字节')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '下载更新' }))
    expect(await screen.findByText('已确认下载。安装包尚未开始传输，可以取消。')).toBeTruthy()
    expect(decide).toHaveBeenCalledWith({ action: 'confirm' })
    expect(screen.queryByRole('button', { name: '下载更新' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: '发现版本 1.2.0' })).toBeNull())
    expect(decide).toHaveBeenCalledWith({ action: 'cancel' })
    expect(dialog).toHaveProperty('open', false)
    expect(network).not.toHaveBeenCalled()
  })

  it('校验通过后说明尚未安装', async () => {
    render(<UpdatePromptDialog />)
    await waitFor(() => expect(prompt).toHaveBeenCalled())
    listener?.({
      revision: 4, consented: true, release,
      status: { phase: 'awaiting-install', receivedBytes: 42, totalBytes: 42, error: null },
    })
    expect(await screen.findByText('安装包已通过来源、完整性和签名校验，尚未安装。')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '下载更新' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: '安装更新' }))
    expect(await screen.findByText('已保存可读书库快照，当前版本尚未替换。')).toBeTruthy()
    expect(decide).toHaveBeenCalledWith({ action: 'install' })
    expect(screen.queryByRole('button', { name: '安装更新' })).toBeNull()
  })

  it('显示下载进度，失败可以重试，稍后安装先收起', async () => {
    const check = vi.fn(async () => ({ ok: true as const, value: {
      state: 'current' as const, currentVersion: '0.2.0', release: null, error: null,
    } }))
    window.congRead.updates.check = check
    render(<UpdatePromptDialog />)
    await waitFor(() => expect(prompt).toHaveBeenCalled())
    listener?.({
      revision: 4, consented: true, release,
      status: { phase: 'downloading', receivedBytes: 7, totalBytes: 42, error: null },
    })
    expect(await screen.findByText('已下载 7 字节 / 42 字节，正在校验，可以取消。')).toBeTruthy()
    listener?.({
      revision: 5, consented: false, release: null,
      status: { phase: 'failed', receivedBytes: 0, totalBytes: 42, error: 'OFFLINE' },
    })
    fireEvent.click(await screen.findByRole('button', { name: '重试' }))
    await waitFor(() => expect(check).toHaveBeenCalledWith({ initiatedBy: 'user' }))
    listener?.({
      revision: 6, consented: true, release,
      status: { phase: 'awaiting-install', receivedBytes: 42, totalBytes: 42, error: null },
    })
    fireEvent.click(await screen.findByRole('button', { name: '稍后安装' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: '发现版本 1.2.0' })).toBeNull())
  })
})
