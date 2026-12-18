// @vitest-environment node
import { expect, it } from 'vitest'
import { TaskCoordinator } from '../../src/main/services/tasks/coordinator'
import { runBackupTask, cancelled } from '../../src/main/ipc/backup-task'
import { V1_IPC_CHANNELS } from '../../src/shared/ipc'
import { validateV1IpcRequest, validateV1IpcResponse } from '../../src/shared/validation'

it('队列及计算中可取消，提交后任务不可取消', async () => {
  const coordinator = new TaskCoordinator()
  const queued = runBackupTask(coordinator, 'backup', async () => 'unexpected')
  expect(coordinator.cancel(coordinator.list()[0]!.id)).toBe(true)
  await expect(queued).rejects.toBe(cancelled)
  const pending = runBackupTask(coordinator, 'restore', async task => {
    const id = coordinator.list().find(item => item.state === 'running')!.id
    expect(coordinator.cancel(id)).toBe(true)
    expect(task.signal.aborted).toBe(true)
    expect(task.enterCommit()).toBe(false)
  })
  await expect(pending).rejects.toBe(cancelled)
  const saved = await runBackupTask(coordinator, 'backup', async task => {
    expect(task.enterCommit()).toBe(true)
    const id = coordinator.list().find(item => item.state === 'running')!.id
    expect(coordinator.cancel(id)).toBe(false)
    return 'saved'
  })
  expect(saved).toBe('saved')
})

it('恢复契约限制分页与会话，拒绝伪造路径和额外数据', () => {
  const channel = V1_IPC_CHANNELS.backup.restore
  const sessionId = '11111111-1111-4111-8111-111111111111'
  const request = { action: 'page', sessionId, offset: 0 }
  const page = { sessionId, offset: 0, counts: { new: 1, duplicate: 0, conflict: 0 },
    items: [{ kind: 'new', title: '新书', differences: [] }] }
  expect(validateV1IpcRequest(channel, request)).toBe(true)
  expect(validateV1IpcRequest(channel, { ...request, offset: -1 })).toBe(false)
  expect(validateV1IpcRequest(channel, { ...request, path: 'fake' })).toBe(false)
  expect(validateV1IpcRequest(channel, { action: 'confirm', sessionId, choices: [{ index: 0, prefer: 'overwrite' }] })).toBe(false)
  expect(validateV1IpcResponse(channel, { ok: true, value: page }, request)).toBe(true)
  for (const value of [{ ...page, offset: 1 }, { ...page, path: 'fake' },
    { ...page, items: [{ ...page.items[0], originalPath: 'private' }] }]) {
    expect(validateV1IpcResponse(channel, { ok: true, value }, request)).toBe(false)
  }
})
