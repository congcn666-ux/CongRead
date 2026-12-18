import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BackupDialog } from '../../src/renderer/pages/BackupDialog'

afterEach(() => vi.unstubAllGlobals())

it('冲突逐项选择后才能确认，只传回序号和选择，成功后刷新书架', async () => {
  const sessionId = '11111111-1111-4111-8111-111111111111'
  const restore = vi.fn().mockResolvedValueOnce({ ok: true, value: { sessionId, offset: 0,
    counts: { new: 0, duplicate: 0, conflict: 1 }, items: [{ kind: 'conflict', title: '雨声',
      differences: [{ field: '作者', local: '小林', incoming: '小雨' }] }] } })
    .mockResolvedValueOnce({ ok: true, value: { restoredBookCount: 0 } })
  const refresh = vi.fn()
  vi.stubGlobal('congRead', { backup: { restore } })
  const { container } = render(<BackupDialog disabled={false} onRestored={refresh} />)
  const dialog = container.querySelector('dialog')!
  dialog.showModal = () => { dialog.open = true }
  fireEvent.click(screen.getByRole('button', { name: '备份书库' }))
  fireEvent.click(screen.getByRole('button', { name: '从备份恢复' }))
  expect(await screen.findByRole('button', { name: /1 项待选择/ })).toBeDisabled()
  expect(dialog.textContent).toContain('小雨')
  fireEvent.click(screen.getByRole('radio', { name: '采用备份' }))
  fireEvent.click(screen.getByRole('button', { name: '确认合并' }))
  await screen.findByText(/恢复完成/)
  expect(restore).toHaveBeenLastCalledWith({ action: 'confirm', sessionId, choices: [{ index: 0, prefer: 'incoming' }] })
  expect(refresh).toHaveBeenCalledOnce()
})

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
