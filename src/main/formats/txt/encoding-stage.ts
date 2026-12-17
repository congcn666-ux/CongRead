import { createHash } from 'node:crypto'
import { mkdtemp, open, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { isSourceEncoding, type Book } from '../../../shared/models'
import { ImportError } from '../../services/import/errors'
import { openEncodingSource } from './encoding-source'
import { checkTxtAbort, readCanonicalTxt, Utf8DecodeMismatch } from './stream'

interface EncodingStage {
  file: string
  book: Book
}

/** Only the confirmed switch enters here. A preview never stages or publishes a file. */
export async function withEncodingStage<T>(
  userData: string, current: Book, encoding: unknown, signal: AbortSignal,
  consume: (stage: EncodingStage) => Promise<T>,
): Promise<T> {
  if (!isSourceEncoding(encoding) || encoding === current.sourceEncoding) throw new ImportError('INVALID_REQUEST')
  const source = await openEncodingSource(userData, current, signal)
  if (typeof source === 'string') throw new ImportError('FILE_NOT_READABLE')
  try {
    const directory = await mkdtemp(path.join(userData, 'books', current.id, '.encoding-'))
    const file = path.join(directory, 'content.txt')
    try {
      const hash = createHash('sha256')
      let contentLength = 0
      const output = await open(file, 'wx')
      try {
        for await (const chunk of readCanonicalTxt(source, encoding, signal)) {
          await output.writeFile(chunk)
          hash.update(chunk)
          contentLength += chunk.length
        }
        await output.sync()
      } catch (error) {
        if (error instanceof Utf8DecodeMismatch) throw new ImportError('DECODE_FAILED')
        throw error
      } finally { await output.close() }
      await source.assertUnchanged()
      checkTxtAbort(signal)
      const book = { ...current, sourceEncoding: encoding, contentLength, contentHash: hash.digest('hex') }
      return await consume({ file, book })
    } finally {
      await rm(file, { force: true })
      // Publishing removes the empty directory before COMMIT, including on an abrupt exit.
      try { await rmdir(directory) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  } finally { await source.close() }
}
