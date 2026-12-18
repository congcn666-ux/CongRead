import { createReadStream } from 'node:fs'
import path from 'node:path'
import { BACKUP_FILE_EXTENSION } from '../../../shared/backup'
import { writeExport } from '../export/write'
import { collectBackupToTempArchive, type BackupStagingOptions } from './snapshot-collector'

export async function saveBackup(options: BackupStagingOptions & { beforePublish?: () => void }, target: string, check: () => void) {
  if (!path.isAbsolute(target) || path.extname(target).toLowerCase() !== BACKUP_FILE_EXTENSION ||
      /[:\0]/.test(target.slice(path.parse(target).root.length))) throw new Error('Invalid backup destination')

  function guard() {
    options.signal?.throwIfAborted()
    check()
  }
  let ready = false
  await writeExport(options.userDataPath, target, async handle => {
    const staged = await collectBackupToTempArchive(options)
    try {
      guard()
      await handle.writeFile(createReadStream(staged.archivePath), { signal: options.signal })
      if ((await handle.stat()).size !== staged.archiveBytes) throw new Error('Incomplete backup')
    } finally {
      await staged.cleanup()
    }
    ready = true
  }, () => {
    guard()
    if (ready) options.beforePublish?.()
  })
}
