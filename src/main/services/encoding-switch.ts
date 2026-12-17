import { constants, renameSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import type { SourceEncoding } from '../../shared/models'
import type { EncodingSwitchResult } from '../../shared/encoding'
import { planEncodingMigration } from './encoding-migration'
import type { SqliteRepositoryContext } from '../db/repositories'
import { withEncodingStage } from '../formats/txt/encoding-stage'
import { openBookCanonical, openChapterStage } from './chapters/canonical-capability'
import { prepareRebuiltChapters } from './chapters/rebuild'
import { AppError } from './errors'
import { digestCanonicalFile } from './import/digest'
import { readPostImportWork } from './import/post-processing'
import { inspectImportPath } from './import/source'
import { IMPORT_DIRECTORY_ID } from './import/workspace'
import { recoverEncodingIndex, withEncodingIndex } from './search/encoding-index'

const active = new Set<string>()
const backupPrefix = '.encoding-'

/** The backup name records the candidate generation. SQLite decides which side won a crash. */
export async function recoverEncodingSwitches(userData: string, repositories: SqliteRepositoryContext) {
  for (const name of await readdir(userData)) {
    if (!name.startsWith(backupPrefix) || !name.endsWith('.bak')) continue
    const id = name.slice(backupPrefix.length, backupPrefix.length + 36)
    const generation = name.slice(backupPrefix.length + 37, -4)
    if (!IMPORT_DIRECTORY_ID.test(id) || !IMPORT_DIRECTORY_ID.test(generation) ||
      name !== `${backupPrefix}${id}-${generation}.bak`) continue
    const marker = path.join(userData, name)
    await inspectImportPath(marker, 'directory')
    const backup = path.join(marker, 'previous.txt')
    const snapshot = repositories.chapters.getSnapshot(id)
    const committed = snapshot.analysis?.generation === generation
    const canonical = path.join(userData, 'books', id, 'content.txt')
    const signal = new AbortController().signal
    const current = openBookCanonical(userData, id)
    try {
      if ((await digestCanonicalFile(canonical, signal)).contentHash !== snapshot.contentHash) {
        const { stats } = await inspectImportPath(backup, 'file')
        if (committed || stats.nlink !== 1 || (await digestCanonicalFile(backup, signal)).contentHash !== snapshot.contentHash) {
          throw new AppError('STORAGE_FAILED', '无法核实编码切换的恢复副本。')
        }
        current.assertCurrent()
        current.close()
        renameSync(backup, canonical)
      }
      await recoverEncodingIndex(userData, id, committed)
      await rm(backup, { force: true })
      await rmdir(marker)
    } finally { current.close() }
  }
}

class EncodingBackup {
  private readonly marker: string
  private readonly backup: string
  private readonly canonical: string
  private published = false
  private committed = false

  constructor(private readonly userData: string, private readonly id: string, generation: string) {
    this.marker = path.join(userData, `${backupPrefix}${id}-${generation}.bak`)
    this.backup = path.join(this.marker, 'previous.txt')
    this.canonical = path.join(userData, 'books', id, 'content.txt')
  }

  async prepare() {
    await mkdir(this.marker)
    try {
      await copyFile(this.canonical, this.backup, constants.COPYFILE_EXCL)
      const handle = await open(this.backup, 'r+')
      try { await handle.sync() } finally { await handle.close() }
    } catch (error) {
      await this.cleanup()
      throw error
    }
  }

  // Keep the synchronous rename and SQL COMMIT on the same Main event-loop turn.
  commit(write: () => void) {
    try {
      write()
      this.committed = true
    } catch (error) {
      if (this.published) {
        renameSync(this.backup, this.canonical)
        this.published = false
      }
      throw error
    }
  }

  publish(file: string) {
    renameSync(file, this.canonical)
    this.published = true
  }

  async recover(error: unknown) {
    await recoverEncodingIndex(this.userData, this.id, this.committed)
    if (!this.committed) {
      if (!this.published) await this.cleanup()
      throw error
    }
  }

  async cleanup() {
    await rm(this.backup, { force: true })
    await rmdir(this.marker)
  }
}

export async function switchEncoding(userData: string, repositories: SqliteRepositoryContext, workers: string,
  id: string, encoding: SourceEncoding, signal: AbortSignal, confirmedRevision?: string): Promise<EncodingSwitchResult> {
  const key = path.join(userData, 'books', id)
  if (active.has(key)) throw new AppError('CANCELLED', '这本书正在切换编码。')
  active.add(key)
  try {
    const current = await repositories.library.get(id)
    if (await readPostImportWork(userData, current)) throw new AppError('CANCELLED', '请等待导入任务完成后再切换编码。')
    const expectedGeneration = repositories.chapters.getSnapshot(id).analysis?.generation ?? null
    const original = openBookCanonical(userData, id)
    try {
      return await withEncodingStage<EncodingSwitchResult>(userData, current, encoding, signal, async ({ file, book }) => {
        const staged = openChapterStage(file, id)
        try {
          const migration = await planEncodingMigration(userData, workers, current, book, file, repositories.encoding.anchors(id), signal)
          const { impact, revision } = migration
          if ((impact.lowConfidence || impact.ambiguous || impact.missing || confirmedRevision) && confirmedRevision !== revision) {
            return { state: 'confirmation', impact, revision }
          }
          const prepared = await prepareRebuiltChapters(path.join(workers, 'chapter-worker.js'), file, book, signal)
          const hidden = repositories.encoding.hidden(book)
          original.assertCurrent()
          const backup = new EncodingBackup(userData, id, prepared.generation)
          await backup.prepare()
          try {
            await withEncodingIndex(userData, path.join(workers, 'search-worker.js'), {
              filename: file, book, outline: prepared.outline, generation: prepared.generation, hiddenOffsets: hidden.offsets, signal,
            }, publishIndex => backup.commit(() => {
              repositories.encoding.commit(current, book, { ...prepared, expectedGeneration }, hidden.revision, migration, () => {
                if (signal.aborted) throw new AppError('CANCELLED', '已取消编码切换。')
                original.assertCurrent()
                staged.assertCurrent()
                original.close()
                staged.close()
                publishIndex()
                backup.publish(file)
              })
            }))
          } catch (error) { await backup.recover(error) }
          await backup.cleanup()
          return { state: 'applied', impact, book: await repositories.library.get(id) }
        } finally { staged.close() }
      })
    } finally { original.close() }
  } finally { active.delete(key) }
}
