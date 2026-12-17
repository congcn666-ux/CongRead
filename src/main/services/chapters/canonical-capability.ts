import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, type BigIntStats } from 'node:fs'
import path from 'node:path'
import { normalizeImportPath } from '../import/source'
import { IMPORT_INTENT_FILE, IMPORT_OWNER_FILE } from '../import/workspace'
import { isChapterGeneration } from './outline-validation'
import { chapterStageUserData, MAX_CHAPTER_CANONICAL_BYTES, type ChapterSourceIdentity } from './worker-protocol'

function same(a: BigIntStats, b: BigIntStats): boolean {
  return (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).every((key) => a[key] === b[key])
}
function inspect(filename: string, kind: 'file' | 'directory'): BigIntStats {
  const root = path.parse(filename).root
  let current = root, result = lstatSync(root, { bigint: true })
  if (!result.isDirectory() || result.isSymbolicLink()) throw new Error('Invalid canonical capability')
  const parts = filename.slice(root.length).split(path.sep).filter(Boolean)
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]); result = lstatSync(current, { bigint: true })
    if (result.isSymbolicLink() || (index < parts.length - 1 && !result.isDirectory())) throw new Error('Invalid canonical capability')
  }
  const canonical = realpathSync(filename)
  if ((process.platform === 'win32' ? canonical.toLowerCase() : canonical) !==
    (process.platform === 'win32' ? filename.toLowerCase() : filename) ||
    (kind === 'file' ? !result.isFile() || result.nlink !== 1n : !result.isDirectory())) throw new Error('Invalid canonical capability')
  return result
}
function settled(directory: string): void {
  for (const name of [IMPORT_OWNER_FILE, IMPORT_INTENT_FILE]) {
    try { lstatSync(path.join(directory, name)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    throw new Error('Unsettled import')
  }
}

export interface ChapterCanonicalCapability {
  readonly handle: number
  readonly source: ChapterSourceIdentity
  readonly assertCurrent: () => void
  readonly close: () => void
}
/** Read-only open/stat capability. Main may validate it but must never read its body. */
export function openChapterCanonical(userData: string, bookId: string): ChapterCanonicalCapability {
  if (!isChapterGeneration(bookId)) throw new Error('Invalid canonical capability')
  return openBookCanonical(userData, bookId)
}

/** Pin an imported (or migrated) TXT by file identity until its reader commits. */
export function openBookCanonical(userData: string, bookId: string): ChapterCanonicalCapability {
  if (normalizeImportPath(userData) !== userData || !isChapterGeneration(bookId.toLowerCase())) throw new Error('Invalid canonical capability')
  const directory = path.join(userData, 'books', bookId)
  return openChapterContent(path.join(directory, 'content.txt'), directory)
}

/** Only the private staged file is opened; the currently published content remains untouched. */
export function openChapterStage(filename: string, bookId: string): ChapterCanonicalCapability {
  const userData = chapterStageUserData(filename, bookId)
  return openChapterContent(filename, path.join(userData, 'books', bookId))
}

function openChapterContent(filename: string, bookDirectory: string): ChapterCanonicalCapability {
  const directory = path.dirname(filename)
  const folder = inspect(directory, 'directory'); settled(bookDirectory)
  const before = inspect(filename, 'file')
  if (before.size > BigInt(MAX_CHAPTER_CANONICAL_BYTES)) throw new Error('Canonical limit')
  const handle = openSync(filename, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK))
  try {
    if (!same(before, fstatSync(handle, { bigint: true }))) throw new Error('Canonical changed')
    let closed = false
    return Object.freeze({ handle, source: Object.freeze({ dev: String(before.dev), ino: String(before.ino), size: Number(before.size),
      mtimeNs: String(before.mtimeNs), ctimeNs: String(before.ctimeNs), folderDev: String(folder.dev), folderIno: String(folder.ino) }),
    assertCurrent: () => {
      if (closed) throw new Error('Canonical closed')
      settled(bookDirectory)
      const currentFolder = inspect(directory, 'directory')
      if (folder.dev !== currentFolder.dev || folder.ino !== currentFolder.ino ||
        !same(before, inspect(filename, 'file')) || !same(before, fstatSync(handle, { bigint: true }))) throw new Error('Canonical changed')
    },
    close: () => { if (!closed) { closed = true; closeSync(handle) } },
    })
  } catch (error) { closeSync(handle); throw error }
}

export function sameChapterSource(a: ChapterSourceIdentity, b: ChapterSourceIdentity): boolean {
  return (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'folderDev', 'folderIno'] as const).every((key) => a[key] === b[key])
}
