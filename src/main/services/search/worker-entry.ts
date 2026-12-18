import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { parentPort, workerData } from 'node:worker_threads'
import { MAX_BOOK_BYTES, MAX_CANONICAL_TEXT_UNITS } from '../../../shared/models'
import { isSearchField, isSearchHash, isSearchIdentifier, isSearchText } from '../../../shared/search'
import { DatabaseConnection } from '../../db/connection'
import { AppError } from '../errors'
import { IMPORT_DIRECTORY_ID } from '../import/workspace'
import { MAX_SEARCH_CACHE_BYTES } from './cache-files'
import { MAX_SEARCH_CHUNKS_PER_BOOK, SearchRepository } from './repository'
import { parseSearchFieldUpdate } from './contracts'
import { MAX_TXT_CHAPTERS } from '../chapters/outline'
import { assertSearchCacheIntegrity } from './integrity'
import { chunkLogicalDocument } from './txt-chunks'
import type { IndexWorkerInput, IndexWorkerMessage } from './worker-protocol'

function post(message: IndexWorkerMessage): void { parentPort?.postMessage(message) }
function inspect(input: IndexWorkerInput): void {
  if (!path.isAbsolute(input.filename) || input.filename !== path.resolve(input.filename) ||
    path.basename(input.filename) !== 'index.sqlite' || path.basename(path.dirname(path.dirname(input.filename))) !== 'search-cache' ||
    !path.basename(path.dirname(input.filename)).endsWith('.tmp') ||
    !IMPORT_DIRECTORY_ID.test(path.basename(path.dirname(input.filename)).replace(/\.tmp$/, ''))) throw new Error('Invalid worker capability')
  const root = path.parse(input.filename).root
  let current = root
  for (const part of input.filename.slice(root.length).split(path.sep)) {
    current = path.join(current, part)
    if (lstatSync(current).isSymbolicLink()) throw new Error('Invalid worker capability')
  }
  const canonical = realpathSync(input.filename)
  if ((process.platform === 'win32' ? canonical.toLowerCase() : canonical) !==
    (process.platform === 'win32' ? input.filename.toLowerCase() : input.filename)) throw new Error('Invalid worker capability')
  const file = lstatSync(input.filename, { bigint: true })
  if (!file.isFile() || file.nlink !== 1n || String(file.dev) !== input.dev || String(file.ino) !== input.ino ||
    file.size > BigInt(MAX_SEARCH_CACHE_BYTES)) throw new Error('Invalid worker capability')
}

function run(input: IndexWorkerInput): void {
  if (input?.mode !== undefined && input.mode !== 'build' && input.mode !== 'integrity') throw new Error('Invalid worker mode')
  const verifying = input?.mode === 'integrity'
  const facts = input?.expectedFacts
  const expectedKeys = facts?.chapterRevision === undefined
    ? ['title', 'contentLength']
    : ['title', 'contentLength', 'chapterRevision', 'chapters',
      ...(facts.author === undefined ? [] : ['author']),
      ...(facts.bookmarks === undefined ? [] : ['bookmarks']),
      ...(facts.marks === undefined ? [] : ['marks']),
      ...(facts.tags === undefined ? [] : ['tags'])]
  if (facts !== undefined && (!verifying || !facts || typeof facts !== 'object' || Array.isArray(facts) ||
    Object.keys(facts).length !== expectedKeys.length || !expectedKeys.every((key) => Object.hasOwn(facts, key)) ||
    typeof facts.title !== 'string' || !facts.title.trim() || facts.title.length > 1000 ||
    !isSearchText(facts.title) || !Number.isSafeInteger(facts.contentLength) || facts.contentLength < 0 || facts.contentLength > MAX_CANONICAL_TEXT_UNITS ||
    (facts.chapterRevision !== undefined && (!isSearchHash(facts.chapterRevision) || !Array.isArray(facts.chapters) ||
      facts.chapters.length > MAX_TXT_CHAPTERS ||
      (facts.author !== undefined && facts.author !== null && (typeof facts.author !== 'string' || !facts.author.trim() ||
        facts.author.length > 1000 || !isSearchText(facts.author))) ||
      (facts.bookmarks !== undefined && (!Array.isArray(facts.bookmarks) ||
        facts.bookmarks.length + facts.chapters.length > MAX_SEARCH_CHUNKS_PER_BOOK)) ||
      (facts.marks !== undefined && (!Array.isArray(facts.marks) ||
        facts.marks.length + facts.chapters.length > MAX_SEARCH_CHUNKS_PER_BOOK)) ||
      new Set(facts.chapters.map((chapter) => chapter?.id)).size !== facts.chapters.length ||
      facts.chapters.some((chapter) => !chapter || !isSearchIdentifier(chapter.id) || typeof chapter.title !== 'string' ||
        !chapter.title.trim() || chapter.title.length > 64 || !isSearchText(chapter.title) ||
        !Number.isSafeInteger(chapter.offset) || chapter.offset < 0 || chapter.offset > facts.contentLength ||
        Object.keys(chapter).length !== 3))))) {
    throw new Error('Invalid expected facts')
  }
  const update = input?.update === undefined ? undefined : parseSearchFieldUpdate(input.update)
  if (!input || input.schemaVersion !== 1 || !IMPORT_DIRECTORY_ID.test(input.bookId) || !isSearchHash(input.contentHash) ||
    (input.chapterRevision !== undefined && !isSearchHash(input.chapterRevision)) ||
    !(input.cancellation instanceof SharedArrayBuffer) || input.cancellation.byteLength !== 4 ||
    !Array.isArray(input.documents) || input.documents.length < (update || verifying ? 0 : 1) || input.documents.length > MAX_SEARCH_CHUNKS_PER_BOOK ||
    (verifying && (update !== undefined || input.documents.length !== 0)) ||
    (update && (update.bookId !== input.bookId || update.contentHash !== input.contentHash))) throw new Error('Invalid worker input')
  const flag = new Int32Array(input.cancellation)
  const check = () => { if (Atomics.load(flag, 0) !== 0) throw new AppError('CANCELLED', '索引任务已取消。') }
  check()
  let total = 0, bodies = 0
  let format: 'txt' | 'epub' | undefined
  for (const { field, source } of input.documents) {
    if (!isSearchField(field) || !source || source.bookId !== input.bookId || !isSearchIdentifier(source.id) ||
      typeof source.text !== 'string' || source.text.length > MAX_CANONICAL_TEXT_UNITS || (update && !update.fields.includes(field))) throw new Error('Invalid worker document')
    const docFormat = source.locator?.format
    if (docFormat !== 'txt' && docFormat !== 'epub') throw new Error('Invalid worker document')
    if (format !== undefined && format !== docFormat) throw new Error('Invalid worker document')
    format = docFormat
    total += source.text.length
    if (field === 'body') {
      bodies++
      if (docFormat === 'txt' && createHash('sha256').update(source.text, 'utf8').digest('hex') !== input.contentHash) throw new Error('Content changed')
    }
  }
  const validBodies = format === 'epub'
    ? (verifying ? bodies === 0 : bodies <= MAX_SEARCH_CHUNKS_PER_BOOK)
    : bodies === (verifying || update && !update.fields.includes('body') ? 0 : 1)
  if (!validBodies || total > 4 * MAX_BOOK_BYTES) throw new Error('Invalid worker document')
  check(); inspect(input)
  const connection = new DatabaseConnection(input.filename, 1000, 'DELETE').open()
  let lastSent = -Infinity
  const progress = (completedUnits: number) => {
    const now = performance.now()
    if (completedUnits === total || now - lastSent >= 50) { post({ type: 'progress', completedUnits, totalUnits: total }); lastSent = now }
  }
  try {
    if (verifying) {
      assertSearchCacheIntegrity(connection, { id: input.bookId, contentHash: input.contentHash, ...facts }, check,
        (phase) => post({ type: 'progress', completedUnits: phase, totalUnits: 3 }))
    } else {
      connection.database.exec(`PRAGMA cache_size=-8192; PRAGMA max_page_count=${Math.floor(MAX_SEARCH_CACHE_BYTES / 4096)}`)
      const repository = new SearchRepository(connection, { readOnly: update !== undefined })
      function *documents() {
        let base = 0
        for (const document of input.documents) {
          for (const chunk of chunkLogicalDocument(document.source, input.contentHash,
            { field: document.field, reportProgress: (completed) => progress(base + completed) })) {
            check()
            yield chunk
          }
          base += document.source.text.length
        }
        check()
      }
      if (update) repository.updateFields(update, documents(), input.chapterRevision)
      else repository.replaceBook({ id: input.bookId, contentHash: input.contentHash,
        chapterRevision: input.chapterRevision }, documents())
      check()
    }
  } finally { connection.close() }
  inspect(input)
}

try {
  run(workerData as IndexWorkerInput)
  post({ type: 'complete' })
} catch (error) {
  post({ type: error instanceof AppError && error.code === 'CANCELLED' ? 'cancelled' : 'failed' })
  process.exitCode = 1
} finally { parentPort?.close() }
