import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { UpdateSettingsDialog } from '../../src/renderer/features/updates/UpdateSettingsDialog'
import type { CongReadApi } from '../../src/shared/ipc-contract'

describe('更新设置', () => {
  it('保存启动检查开关，并展示检查到的摘要', async () => {
    const settings = vi.fn(async (request: { action: string; checkOnStartup?: boolean }) => ({
      ok: true as const,
      value: { checkOnStartup: request.action === 'save' ? request.checkOnStartup === true : true },
    }))
    const check = vi.fn(async () => ({
      ok: true as const,
      value: {
        state: 'available' as const,
        currentVersion: '0.2.0',
        release: { version: '1.2.0', summary: '修复续读。', bytes: 42 },
        error: null,
      },
    }))
    window.congRead = {
      updates: {
        settings, check,
        prompt: vi.fn(async () => ({
          ok: true,
          value: {
            revision: 0, consented: false, release: null,
            status: { phase: 'idle', receivedBytes: 0, totalBytes: null, error: null },
          },
        })),
      },
    } as unknown as CongReadApi
    HTMLDialogElement.prototype.showModal = function showModal() { this.open = true }
    render(<UpdateSettingsDialog />)
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }))
    const toggle = await screen.findByRole('checkbox', { name: '启动后检查更新' })
    expect(toggle).toHaveProperty('checked', true)
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(settings).toHaveBeenCalledWith({ action: 'save', checkOnStartup: false })
      expect(screen.getByRole('button', { name: '立即检查' })).toBeEnabled()
    })
    fireEvent.click(screen.getByRole('button', { name: '立即检查' }))
    expect(await screen.findByText('发现版本 1.2.0。修复续读。')).toBeTruthy()
    expect(check).toHaveBeenCalledWith({ initiatedBy: 'user' })
  })
})
