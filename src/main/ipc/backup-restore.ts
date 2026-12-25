import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron'
import { V1_IPC_CHANNELS, type BackupRestoreRequest, type BackupRestoreResponse, type RestorePreview } from '../../shared/ipc'
import { validateV1IpcRequest } from '../../shared/validation'
import { BACKUP_FILE_EXTENSION } from '../../shared/backup'
import type { RepositoryContext } from '../services/repository-contracts'
import type { TaskCoordinator } from '../services/tasks/coordinator'
import { commitRestore } from '../services/backup/commit-restore'
import { cancelled, runBackupTask, stagingProgress } from './backup-task'
import type { MainLocaleResolver } from './locale'
import { assertTrustedSender } from './trusted-sender'

type Session = Awaited<ReturnType<NonNullable<RepositoryContext['prepareRestore']>>>
type Pending = { sessionId: string; session: Session; owner: IpcMainInvokeEvent['sender']; release: () => void }

function page({ sessionId, session: { plan } }: Pending, offset: number): RestorePreview {
  const labels = { title: '书名', author: '作者', description: '简介', coverHash: '封面摘要', trashed: '位置' }
  function display(value: string | boolean | null) {
    if (typeof value === 'boolean') return value ? '回收站' : '书架'
    return value ?? '未设置'
  }
  return { sessionId, offset, counts: plan.counts, items: plan.items.slice(offset, offset + 10).map(item => ({
    kind: item.kind, title: item.incoming.title,
    differences: item.kind === 'conflict' ? item.differences.map(key => ({
      field: labels[key], local: display(item.local[key]), incoming: display(item.incoming[key]),
    })) : [],
  })) }
}

async function cleanup(session: Session, keepSnapshot = false) {
  await session.candidate.cleanup().catch(() => undefined)
  if (!keepSnapshot) await session.snapshot.cleanup().catch(() => undefined)
}

export function restoreHandlers(profile: string, prepare: RepositoryContext['prepareRestore'], disposed: () => boolean,
  coordinator: TaskCoordinator | undefined, changed?: (id: string) => void, getLocale?: MainLocaleResolver) {
  let pending: Pending | undefined
  let busy = false
  function take() {
    const current = pending
    pending = undefined
    current?.release()
    return current
  }
  function dispose() {
    const active = take()
    if (active) return cleanup(active.session)
  }

  async function restore(event: IpcMainInvokeEvent, input: unknown): Promise<BackupRestoreResponse> {
    const denied = { ok: false, error: { code: 'PERMISSION_DENIED', message: '无法继续此恢复操作。' } } as const
    const invalid = { ok: false, error: { code: 'INVALID_REQUEST', message: '请重新选择备份并确认冲突。' } } as const
    function check() {
      if (disposed()) throw denied
      try { assertTrustedSender(event) } catch { throw denied }
    }
    try { check() } catch { return denied }
    if (!validateV1IpcRequest(V1_IPC_CHANNELS.backup.restore, input)) return invalid
    if (!prepare || !coordinator) return { ok: false, error: { code: 'UNSUPPORTED_FORMAT', message: '当前书库不支持恢复。' } }
    if (busy) return { ok: false, error: { code: 'CONFLICT', message: '已有恢复任务正在运行。' } }
    busy = true
    const request = input as BackupRestoreRequest
    let committing = false
    try {
      if ('source' in request) {
        const owner = BrowserWindow.fromWebContents(event.sender)
        if (!owner || (pending && pending.owner !== event.sender)) return denied
        await dispose()
        check()
        const locale = getLocale ? await getLocale() : 'zh-CN'
        const result = await dialog.showOpenDialog(owner, {
          title: locale === 'en' ? 'Choose Library Backup' : '选择书库备份',
          properties: ['openFile', 'dontAddToRecent'],
          filters: [{ name: locale === 'en' ? 'CongRead Library Backup' : 'CongRead 书库备份', extensions: [BACKUP_FILE_EXTENSION.slice(1)] }],
        })
        check()
        if (result.canceled || !result.filePaths.length) return cancelled
        const sessionId = randomUUID()
        const session = await runBackupTask(coordinator, 'restore', async task => {
          task.reportProgress({ completedUnits: 1, message: '正在检查备份与数据库' })
          const data = await prepare(result.filePaths[0], { userDataPath: profile, appVersion: app.getVersion(),
            signal: task.signal, onProgress: stagingProgress(task, '正在校验本机自动快照') })
          try {
            check()
            task.reportProgress({ completedUnits: 100, message: '合并计划已生成' })
            if (!task.enterFinalize()) throw cancelled
            return data
          } catch (error) { await cleanup(data); throw error }
        })
        try { check() } catch (error) { await cleanup(session); throw error }
        const close = () => { void dispose() }
        event.sender.once('destroyed', close)
        event.sender.once('did-start-loading', close)
        pending = { sessionId, session, owner: event.sender, release: () => {
          event.sender.removeListener('destroyed', close)
          event.sender.removeListener('did-start-loading', close)
        } }
        return { ok: true, value: page(pending, 0) }
      }
      if (!pending || pending.owner !== event.sender || request.sessionId !== pending.sessionId) return invalid
      if (request.action === 'discard') {
        await dispose()
        return { ok: true, value: { discarded: true } }
      }
      if (request.action === 'page') {
        if (request.offset >= pending.session.plan.items.length) return invalid
        return { ok: true, value: page(pending, request.offset) }
      }
      const { session } = pending
      const choices = request.choices.map(({ index, prefer }) => ({
        contentHash: session.plan.items[index]?.incoming.contentHash ?? '', prefer,
      }))
      take()
      let success = false
      try {
        const counts = await runBackupTask(coordinator, 'restore', task => {
          check()
          task.reportProgress({ completedUnits: 5, message: '正在复核快照和资源' })
          return commitRestore(session, choices, { signal: task.signal, onPhase: phase => {
            if (phase !== 'staged') return
            check()
            task.reportProgress({ completedUnits: 90, message: '正在写入书库，无法取消' })
            if (!task.enterCommit()) throw cancelled
            committing = true
          } })
        })
        success = true
        for (const item of session.plan.items) {
          try { changed?.(item.targetId) } catch { /* Indexes can be rebuilt. */ }
        }
        return { ok: true, value: { restoredBookCount: counts.new } }
      } finally { await cleanup(session, committing && !success) }
    } catch (error) {
      if (error === cancelled) return cancelled
      if (error === denied) return denied
      return { ok: false, error: { code: 'STORAGE_FAILED', message: committing
        ? '恢复未完成。请先重启并检查书库，保留应用数据目录 restore-snapshots 中的自动快照，可从该快照重新恢复。'
        : '未写入书库。请检查备份版本、文件完整性和磁盘空间，书库变化后请重新选择备份。' } }
    } finally { busy = false }
  }
  return { restore, dispose }
}
