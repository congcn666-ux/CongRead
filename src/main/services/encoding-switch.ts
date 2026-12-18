import { constants, lstatSync, renameSync, rmdirSync, type Stats } from 'node:fs'
import { copyFile, mkdir, open, readdir, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { SourceEncoding } from '../../shared/models'
import type { EncodingSwitchResult } from '../../shared/encoding'
import { planEncodingMigration } from './encoding-migration'
import type { SqliteRepositoryContext } from '../db/repositories'
import { withEncodingStage } from '../formats/txt/encoding-stage'
import { openBookCanonical, openChapterStage } from './chapters/canonical-capability'
import { prepareRebuiltChapters } from './chapters/rebuild'
import { AppError } from './errors'
import { digestCanonicalFile } from './import/digest'
import { parsePostImportWork, POST_IMPORT_FILE } from './import/post-processing'
import { readImportControl } from './import/control'
import { inspectImportPath } from './import/source'
import { IMPORT_DIRECTORY_ID } from './import/workspace'
import { recoverEncodingIndex, withEncodingIndex } from './search/encoding-index'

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
      const savedWork = path.join(marker, POST_IMPORT_FILE)
      const control = await readImportControl(savedWork, 1024)
      if (control) {
        if (committed) await rm(savedWork)
        else {
          parsePostImportWork(control.value, { id, contentHash: snapshot.contentHash })
          renameSync(savedWork, path.join(path.dirname(canonical), POST_IMPORT_FILE))
        }
      }
      await rm(backup, { force: true })
      await rmdir(marker)
    } finally { current.close() }
  }
}

class EncodingBackup {
  private readonly marker: string
  private readonly backup: string
  private readonly canonical: string
  private readonly work: string
  private readonly savedWork: string
  private published = false
  private committed = false

  constructor(private readonly userData: string, private readonly id: string, generation: string) {
    this.marker = path.join(userData, `${backupPrefix}${id}-${generation}.bak`)
    this.backup = path.join(this.marker, 'previous.txt')
    this.canonical = path.join(userData, 'books', id, 'content.txt')
    this.work = path.join(userData, 'books', id, POST_IMPORT_FILE)
    this.savedWork = path.join(this.marker, POST_IMPORT_FILE)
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

  publish(file: string, completed?: Stats) {
    renameSync(file, this.canonical)
    this.published = true
    rmdirSync(path.dirname(file))
    if (completed) {
      const now = lstatSync(this.work)
      if (now.dev !== completed.dev || now.ino !== completed.ino || now.ctimeMs !== completed.ctimeMs) {
        throw new AppError('CANCELLED', '导入任务已变化，请重试。')
      }
      renameSync(this.work, this.savedWork)
    }
  }

  async recover(error: unknown) {
    await recoverEncodingIndex(this.userData, this.id, this.committed)
    if (!this.committed) {
      if (lstatSync(this.savedWork, { throwIfNoEntry: false })) renameSync(this.savedWork, this.work)
      if (!this.published) await this.cleanup()
      throw error
    }
  }

  async cleanup() {
    if (this.committed) await rm(this.savedWork, { force: true })
    await rm(this.backup, { force: true })
    await rmdir(this.marker)
  }
}

export async function switchEncoding(userData: string, repositories: SqliteRepositoryContext, workers: string,
  id: string, encoding: SourceEncoding, signal: AbortSignal, confirmedRevision?: string): Promise<EncodingSwitchResult> {
  const current = await repositories.library.get(id)
  const work = await readImportControl(path.join(userData, 'books', id, POST_IMPORT_FILE), 1024)
  if (work && parsePostImportWork(work.value, current).pending.length) {
    throw new AppError('CANCELLED', '请等待导入任务完成后再切换编码。')
  }
  const expectedGeneration = repositories.chapters.getSnapshot(id).analysis?.generation ?? null
  const original = openBookCanonical(userData, id)
  try {
    return await withEncodingStage<EncodingSwitchResult>(userData, current, encoding, signal, async ({ file, book }) => {
      const staged = openChapterStage(file, id)
      try {
        const tags = repositories.tags.searchTags(id)
        const author = repositories.books.readAuthor(id)
        const { anchors, marks, bookmarks } = repositories.encoding.migrationSource(id)
        const migration = await planEncodingMigration(userData, workers, current, book, file, anchors, signal)
        const { impact, revision } = migration
        if ((impact.lowConfidence || impact.ambiguous || impact.missing || confirmedRevision) && confirmedRevision !== revision) {
          return { state: 'confirmation', impact, revision }
        }
        const relocatedOffsets = new Map(migration.matches.map(({ id, start }) => [id, start]))
        const stagedMarks = marks.map(mark => {
          const offset = relocatedOffsets.get(mark.id)
          if (offset === undefined) throw new AppError('STORAGE_FAILED', '无法核实编码切换的批注迁移结果。')
          return { ...mark, offset: offset ?? mark.offset, orphaned: offset === null }
        })
        const stagedBookmarks = bookmarks.map(bookmark => {
          const offset = relocatedOffsets.get(bookmark.id)
          if (offset === undefined) throw new AppError('STORAGE_FAILED', '无法核实编码切换的书签迁移结果。')
          const quote = offset === null ? bookmark.quote : (migration.excerpts.get(bookmark.id) ?? bookmark.quote)
          return { ...bookmark, quote, offset: offset ?? bookmark.offset, orphaned: offset === null }
        })
        const prepared = await prepareRebuiltChapters(path.join(workers, 'chapter-worker.js'), file, book, signal)
        const hidden = repositories.encoding.hidden(book)
        original.assertCurrent()
        const backup = new EncodingBackup(userData, id, prepared.generation)
        await backup.prepare()
        try {
          await withEncodingIndex(userData, path.join(workers, 'search-worker.js'), {
            filename: file, book, outline: prepared.outline, generation: prepared.generation, hiddenOffsets: hidden.offsets,
            marks: stagedMarks, tags, bookmarks: stagedBookmarks, author, signal,
          }, publishIndex => backup.commit(() => {
            repositories.encoding.commit(current, book, { ...prepared, expectedGeneration }, hidden.revision, migration, stagedMarks, () => {
              if (signal.aborted) throw new AppError('CANCELLED', '已取消编码切换。')
              if (!isDeepStrictEqual(tags, repositories.tags.searchTags(id)) || author !== repositories.books.readAuthor(id)) {
                throw new AppError('CANCELLED', '书籍信息已变化，请重新切换编码。')
              }
              original.assertCurrent()
              staged.assertCurrent()
              original.close()
              staged.close()
              publishIndex()
              backup.publish(file, work?.identity)
            }, stagedBookmarks)
          }))
        } catch (error) { await backup.recover(error) }
        await backup.cleanup()
        return { state: 'applied', impact, book: await repositories.library.get(id) }
      } finally { staged.close() }
    })
  } finally { original.close() }
}
