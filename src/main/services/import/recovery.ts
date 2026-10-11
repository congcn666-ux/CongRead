import { opendir } from 'node:fs/promises'
import path from 'node:path'
import type { Book } from '../../../shared/models'
import type { ImportedAsset } from '../../formats'
import { AppError } from '../errors'
import type { BookImportRepositoryContract } from '../repository-contracts'
import { digestCanonicalFile } from './digest'
import { ImportError } from './errors'
import { inspectImportPath, normalizeImportPath } from './source'
import { IMPORT_DIRECTORY_ID, ImportWorkspace } from './workspace'

const TXT_ASSETS: readonly ImportedAsset[] = Object.freeze([
  { role: 'source', relativePath: 'source.bin', mimeType: 'application/octet-stream' },
  { role: 'content', relativePath: 'content.txt', mimeType: 'text/plain; charset=utf-8' },
])
function sameContent(actual: Book, intended: Book): boolean {
  return actual.id === intended.id && actual.contentHash === intended.contentHash && actual.contentLength === intended.contentLength &&
    actual.sourceEncoding === intended.sourceEncoding && actual.importedAt === intended.importedAt &&
    actual.originalFileName === intended.originalFileName && actual.originalPath === intended.originalPath
}
async function existing(library: BookImportRepositoryContract, id: string): Promise<Book | null> {
  try { return await library.getForImportRecovery(id) } catch (error) {
    if (error instanceof AppError && error.code === 'BOOK_NOT_FOUND') return null
    throw error
  }
}

/** Runs before opening IPC/windows, never concurrently with a live import. Unknown data is retained. */
export async function recoverImports(userDataPath: string, library: BookImportRepositoryContract): Promise<{
  readonly recovered: number; readonly cleaned: number
}> {
  const booksRoot = path.join(normalizeImportPath(userDataPath), 'books')
  try { await inspectImportPath(booksRoot, 'directory') } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return Object.freeze({ recovered: 0, cleaned: 0 })
    throw new ImportError('STORAGE_FAILED')
  }
  let recovered = 0, cleaned = 0, visited = 0
  const directory = await opendir(booksRoot)
  for await (const entry of directory) {
    if (++visited > 10000) throw new ImportError('RESOURCE_EXHAUSTED')
    const published = !entry.name.endsWith('.tmp'), id = published ? entry.name : entry.name.slice(0, -4)
    if (!IMPORT_DIRECTORY_ID.test(id)) continue
    const workspace = await ImportWorkspace.resume(userDataPath, id, published, library.importBackend)
    if (!workspace) {
      // A directory without a matching receipt is never claimed. Block only an exposed pending row.
      if (!published && await existing(library, id)) throw new ImportError('STORAGE_FAILED')
      continue
    }
    const stored = await existing(library, id)
    if (!stored) {
      await workspace.cleanup(); cleaned += 1; continue
    }
    const intended = await workspace.readIntent()
    if ((!intended && !published) || (intended && !sameContent(stored, intended))) throw new ImportError('STORAGE_FAILED')
    await workspace.validateAssets(TXT_ASSETS)
    const contentPath = path.join(published ? workspace.bookDirectory : workspace.temporaryDirectory, 'content.txt')
    const digest = await digestCanonicalFile(contentPath, new AbortController().signal)
    if (digest.contentHash !== stored.contentHash || digest.contentLength !== stored.contentLength) throw new ImportError('INVALID_CONTENT')
    // Recheck metadata and the row after the full stream before touching the filesystem.
    await workspace.validateAssets(TXT_ASSETS)
    const latest = await existing(library, id)
    if (!latest || !sameContent(latest, stored)) throw new ImportError('STORAGE_FAILED')
    await workspace.queuePostProcessing(stored)
    if (!published) await workspace.publish()
    await workspace.complete()
    recovered += 1
  }
  return Object.freeze({ recovered, cleaned })
}
