import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BackupDialog } from '../../src/renderer/pages/BackupDialog'

afterEach(() => vi.unstubAllGlobals())

it('选择目标前明确未加密，取消和失败均可重试，连续点击只请求一次', async () => {
  const create = vi.fn().mockResolvedValueOnce({ ok: false, error: { code: 'CANCELLED' } })
    .mockResolvedValueOnce({ ok: false, error: { message: '空间不足' } })
    .mockResolvedValueOnce({ ok: true, value: { backupId: 'saved' } })
  vi.stubGlobal('congRead', { backup: { create } })
  const { container } = render(<BackupDialog disabled={false} />)
  const dialog = container.querySelector('dialog')!
  dialog.showModal = () => { dialog.open = true }
  fireEvent.click(screen.getByRole('button', { name: '备份书库' }))
  expect(screen.getByRole('dialog').textContent).toContain('普通备份不加密')
  expect(create).not.toHaveBeenCalled()
  const save = screen.getByRole('button', { name: '选择保存位置' })
  fireEvent.click(save)
  fireEvent.click(save)
  await screen.findByText('已取消备份。')
  expect(create).toHaveBeenCalledTimes(1)
  expect(create).toHaveBeenCalledWith({ destination: 'file-dialog' })
  fireEvent.click(save)
  await screen.findByText('空间不足')
  fireEvent.click(save)
  await screen.findByText('备份已保存。')
  expect(screen.queryByRole('alert')).toBeNull()
})
