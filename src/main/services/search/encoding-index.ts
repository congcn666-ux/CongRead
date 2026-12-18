import { lstatSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs'
import path from 'node:path'
import type { Book } from '../../../shared/models'
import type { TxtChapterOutline } from '../chapters/outline'
import { AppError } from '../errors'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import { withAnnotationSources, withBookmarkSources, type SearchBookmark, type SearchMark } from './annotation-sources'
import { cachePublications, publishedCacheAccess } from './cache-access'
import { SearchCacheFiles } from './cache-files'
import type { Tag } from '../../../shared/domain'
import { stagedChapterSearchSources, withAuthorSource, withTagSources } from './chapter-sources'
import { readCanonicalFile } from './index-processor'
import { buildVerifiedSearchCache } from './rebuild-processor'

interface EncodingIndexInput {
  readonly filename: string
  readonly book: Book
  readonly outline: TxtChapterOutline
  readonly generation: string
  readonly hiddenOffsets?: ReadonlySet<number>
  readonly tags?: readonly Tag[]
  readonly bookmarks?: readonly SearchBookmark[]
  readonly author?: string | null
  readonly marks: readonly SearchMark[]
  readonly signal: AbortSignal
}

function failed(): never { throw new AppError('STORAGE_FAILED', '编码切换的索引状态已变化。') }
function check(signal: AbortSignal): void {
  if (signal.aborted) throw new AppError('CANCELLED', '编码切换已取消。')
}
function regular(filename: string): BigIntStats | undefined {
  const file = lstatSync(filename, { bigint: true, throwIfNoEntry: false })
  if (file && (!file.isFile() || file.nlink !== 1n)) failed()
  return file
}
// ctime can change on rename. Only the two file identities in this intent may be replaced.
function key(file?: BigIntStats): string | null {
  return file ? [file.dev, file.ino, file.size, file.mtimeNs].join(':') : null
}
function settle(destination: string, committed: boolean): void {
  const marker = destination + '.encoding', backup = destination + '.previous'
  const info = regular(marker)
  if (!info) return
  if (info.size > 512n) failed()
  const intent = JSON.parse(readFileSync(marker, 'utf8'))
  if (typeof intent?.next !== 'string' || !(intent.previous === null || typeof intent.previous === 'string')) failed()
  const current = key(regular(destination)), saved = key(regular(backup))
  if (saved !== null && saved !== intent.previous) failed()
  if (committed) {
    if (current !== intent.next) failed()
    if (saved !== null) unlinkSync(backup)
  } else if (saved !== null) {
    if (current !== null && current !== intent.next) failed()
    renameSync(backup, destination)
  } else if (intent.previous === null && current === intent.next) {
    unlinkSync(destination)
  } else if (current !== intent.previous) failed()
  unlinkSync(marker)
}

/** Startup uses the committed SQL generation, never the mere presence of a staged file. */
export async function recoverEncodingIndex(userData: string, bookId: string, committed: boolean): Promise<void> {
  if (!IMPORT_DIRECTORY_ID.test(bookId)) failed()
  const cache = await SearchCacheFiles.open(userData), destination = path.join(cache.directory, bookId + '.sqlite')
  await cachePublications.write(destination, undefined, () => publishedCacheAccess.write(destination, undefined, async () => {
    await cache.assertRoot()
    if (!regular(destination + '.encoding')) return
    await cache.inspectRepairTarget(bookId)
    settle(destination, committed)
  }))
}

/** Build and verify off the published path. Drain readers before the synchronous SQL transaction. */
export async function withEncodingIndex<T>(userData: string, workerFile: string, input: EncodingIndexInput,
  commit: (publish: () => void) => T): Promise<T> {
  const { book, filename, outline, generation, hiddenOffsets, marks, signal } = input
  check(signal)
  const root = path.join(userData, 'books', book.id)
  if (!IMPORT_DIRECTORY_ID.test(book.id) || path.dirname(path.dirname(filename)) !== root ||
    !path.basename(path.dirname(filename)).startsWith('.encoding-') || path.basename(filename) !== 'content.txt' ||
    outline.contentLength !== book.contentLength || commit.constructor.name === 'AsyncFunction') failed()
  const annotated = withAnnotationSources(stagedChapterSearchSources(book.id, book.contentHash, outline, generation, hiddenOffsets), marks)
  const tagged = withTagSources(annotated, input.tags ?? [])
  const bookmarked = input.bookmarks !== undefined ? withBookmarkSources(tagged, input.bookmarks) : tagged
  const chapters = input.author !== undefined ? withAuthorSource(bookmarked, input.author) : bookmarked
  const cache = await SearchCacheFiles.open(userData), previous = await cache.inspectPublished(book.id)
  const text = await readCanonicalFile(filename, root, book, signal)
  const workspace = await cache.create(book.id, book.contentHash)
  const destination = path.join(cache.directory, book.id + '.sqlite')
  try {
    await buildVerifiedSearchCache(workspace, workerFile, book, text, chapters, signal)
    const prepared = await workspace.preparedPublication()
    return await cachePublications.write(destination, signal, () => publishedCacheAccess.write(destination, signal, async () => {
      const latest = await cache.inspectPublished(book.id), owned = await workspace.assertOwned()
      if (key(latest?.identity) !== key(previous?.identity) || latest?.identity.ctimeNs !== previous?.identity.ctimeNs ||
        key(owned) !== key(prepared) || owned.ctimeNs !== prepared.ctimeNs) failed()
      check(signal)
      const marker = destination + '.encoding', backup = destination + '.previous'
      if (regular(marker) || regular(backup)) failed()
      const intent = JSON.stringify({ previous: key(previous?.identity), next: key(prepared) })
      // A short write or abrupt exit must not leave a partially written recovery marker.
      const pending = path.join(workspace.directory, 'intent')
      writeFileSync(pending, intent, { flag: 'wx', mode: 0o600, flush: true })
      let active = true, started = false, published = false, committed = false
      try {
        const result = commit(() => {
          check(signal)
          if (!active || started || key(regular(destination)) !== key(previous?.identity) ||
            key(regular(workspace.filename)) !== key(prepared) || regular(marker) || regular(backup)) failed()
          renameSync(pending, marker)
          started = true
          if (previous) renameSync(destination, backup)
          renameSync(workspace.filename, destination)
          rmdirSync(workspace.directory)
          published = true
        })
        if (!published || (result && typeof (result as { then?: unknown }).then === 'function')) failed()
        committed = true
        return result
      } finally {
        active = false
        if (started) settle(destination, committed)
        else unlinkSync(pending)
      }
    }))
  } finally { await workspace.cleanup() }
}
