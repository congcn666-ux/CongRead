import { open } from 'node:fs/promises'
import path from 'node:path'
import type { Book } from '../../../shared/models'
import { exactKeys, readImportControl, record } from './control'
import { ImportError } from './errors'
import { inspectImportPath, normalizeImportPath } from './source'

export const POST_IMPORT_FILE = 'processing.pending.json'
export const POST_IMPORT_TYPES = Object.freeze(['analyze', 'index'] as const)
export type PostImportType = (typeof POST_IMPORT_TYPES)[number]
export interface PostImportWork {
  readonly schemaVersion: 1
  readonly bookId: string
  readonly contentHash: string
  /** Remaining work only, not a claim that a processor has run. */
  readonly pending: readonly PostImportType[]
}
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
function validateIdentity(book: Pick<Book, 'id' | 'contentHash'>): void {
  if (!ID.test(book.id) || !/^[0-9a-f]{64}$/.test(book.contentHash)) throw new ImportError('INVALID_REQUEST')
}
function snapshot(book: Pick<Book, 'id' | 'contentHash'>, pending: readonly PostImportType[]): PostImportWork {
  return Object.freeze({ schemaVersion: 1, bookId: book.id, contentHash: book.contentHash, pending: Object.freeze([...pending]) })
}
export function parsePostImportWork(value: unknown, book: Pick<Book, 'id' | 'contentHash'>): PostImportWork {
  validateIdentity(book)
  if (!record(value) || !exactKeys(value, ['schemaVersion', 'bookId', 'contentHash', 'pending']) || value.schemaVersion !== 1 ||
    value.bookId !== book.id || value.contentHash !== book.contentHash || !Array.isArray(value.pending) ||
    value.pending.length > 2 || new Set(value.pending).size !== value.pending.length ||
    value.pending.some((type) => type !== 'analyze' && type !== 'index')) throw new ImportError('INVALID_CONTENT')
  return snapshot(book, value.pending as PostImportType[])
}

/** Main-only query; legacy books without a work manifest remain readable and return null. */
export async function readPostImportWork(userDataPath: string, book: Pick<Book, 'id' | 'contentHash'>): Promise<PostImportWork | null> {
  validateIdentity(book)
  const directory = path.join(normalizeImportPath(userDataPath), 'books', book.id)
  await inspectImportPath(directory, 'directory')
  const control = await readImportControl(path.join(directory, POST_IMPORT_FILE), 1024)
  return control ? parsePostImportWork(control.value, book) : null
}

/** Called only inside an exclusively owned import workspace, before publishing its directory. */
export async function createPostImportWork(directory: string, book: Pick<Book, 'id' | 'contentHash' | 'format'>): Promise<void> {
  validateIdentity(book)
  await inspectImportPath(normalizeImportPath(directory), 'directory')
  const pending: readonly PostImportType[] = book.format === 'epub' ? ['index']
    : book.format === 'pdf' ? []
    : POST_IMPORT_TYPES
  const handle = await open(path.join(directory, POST_IMPORT_FILE), 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(snapshot(book, pending)), 'utf8')
    await handle.sync()
  } finally { await handle.close() }
}
