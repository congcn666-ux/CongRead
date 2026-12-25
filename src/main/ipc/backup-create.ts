import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron'
import { BACKUP_FILE_EXTENSION } from '../../shared/backup'
import { V1_IPC_CHANNELS, type BackupCreateResponse } from '../../shared/ipc'
import { validateV1IpcRequest } from '../../shared/validation'
import type { RepositoryContext } from '../services/repository-contracts'
import { assertTrustedSender } from './trusted-sender'
import { cancelled, runBackupTask, stagingProgress } from './backup-task'
import type { TaskCoordinator } from '../services/tasks/coordinator'
import type { MainLocaleResolver } from './locale'

export function backupCreateHandler(profile: string, save: RepositoryContext['saveBackup'], disposed: () => boolean,
  coordinator?: TaskCoordinator, getLocale?: MainLocaleResolver) {
  let busy = false
  return async (event: IpcMainInvokeEvent, input: unknown): Promise<BackupCreateResponse> => {
    const denied = { ok: false, error: { code: 'PERMISSION_DENIED', message: '不允许此备份请求。' } } as const
    function check() {
      if (disposed()) throw denied
      try { assertTrustedSender(event) } catch { throw denied }
    }
    try { check() } catch { return denied }
    if (!validateV1IpcRequest(V1_IPC_CHANNELS.backup.create, input)) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: '请通过保存对话框选择位置。' } }
    }
    if (!save) return { ok: false, error: { code: 'UNSUPPORTED_FORMAT', message: '当前书库暂不支持备份。' } }
    if (busy) return { ok: false, error: { code: 'CONFLICT', message: '正在创建备份，请稍候。' } }
    busy = true
    try {
      const owner = BrowserWindow.fromWebContents(event.sender)
      if (!owner) return denied
      const locale = getLocale ? await getLocale() : 'zh-CN'
      const result = await dialog.showSaveDialog(owner, {
        title: locale === 'en' ? 'Save Library Backup (Unencrypted)' : '保存书库备份（未加密）',
        defaultPath: 'CongRead-' + new Date().toISOString().slice(0, 10) + BACKUP_FILE_EXTENSION,
        filters: [{ name: locale === 'en' ? 'CongRead Library Backup' : 'CongRead 书库备份', extensions: [BACKUP_FILE_EXTENSION.slice(1)] }],
        properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
      })
      check()
      if (result.canceled) return { ok: false, error: { code: 'CANCELLED', message: '已取消备份。' } }
      const backupId = randomUUID()
      if (coordinator) await runBackupTask(coordinator, 'backup', task => save(profile, result.filePath, app.getVersion(), check, {
        signal: task.signal, onProgress: stagingProgress(task, '正在生成备份'),
        beforePublish: () => { if (!task.enterCommit()) throw cancelled },
      }))
      else await save(profile, result.filePath, app.getVersion(), check)
      return { ok: true, value: { backupId } }
    } catch (error) {
      if (error === denied) return denied
      if (error === cancelled) return cancelled
      return { ok: false, error: { code: 'STORAGE_FAILED', message: '备份失败，请检查保存位置、可用空间及书籍文件后重试。' } }
    } finally { busy = false }
  }
}
