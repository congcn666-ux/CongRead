// Synthetic protocol faults only. No filesystem access or user data.
const { parentPort, workerData } = require('node:worker_threads')
const { book, query } = workerData
const mode = query.keyword
const makeHit = (index) => ({ id: `hit-${index}`, bookId: book.id, sourceId: 'body', field: 'body',
  locator: { schemaVersion: 1, format: 'txt', offset: index }, matchOffset: index, matchLength: mode.length,
  snippet: { text: mode, highlight: { start: 0, end: mode.length } } })
const result = { type: 'result', status: { schemaVersion: 1, bookId: book.id, state: 'ready', staleReason: null,
  contentHash: book.contentHash, indexedContentHash: book.contentHash, indexVersion: 1,
  updatedAt: '2026-10-11T00:00:00.000Z', taskId: null, errorCode: null },
page: { schemaVersion: 1, state: 'ready', items: [makeHit(0)], total: 3, nextCursor: null, indexGeneration: 'generation-1',
  coverage: { indexedBooks: 1, pendingBooks: 0, failedBooks: 0, unsupportedBooks: 0 } } }
if (mode === 'wrong-book') result.page.items[0].bookId = 'foreign-book'
if (mode === 'wrong-status') result.status.contentHash = result.status.indexedContentHash = 'b'.repeat(64)
if (mode === 'wrong-highlight') result.page.items[0].snippet.text = 'x'.repeat(mode.length)
if (mode === 'wrong-field') result.page.items[0].field = 'note'
if (mode === 'oversize-page') result.page.items.push(makeHit(1))
if (mode === 'extra-text') result.body = 'unrequested payload'
if (mode.startsWith('nav-')) {
  const digest = (value) => require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const f = query.filters
  const fingerprint = digest([1, query.scope, mode, query.pageSize, 'document-order', [...f.fields].sort(),
    [...f.formats].sort(), [...f.statuses].sort(), [...f.tagIds].sort(), f.includeDeleted, book.id, book.contentHash,
    book.format, book.status, book.deletedAt, [...book.tagIds].sort(), book.chapterRevision ?? null])
  result.page.total = 1
  result.page.navigation = { startIndex: 0, previousCursor: null, lastCursor: null, contentHash: book.contentHash,
    snapshotId: digest([result.page.indexGeneration, fingerprint]) }
  if (mode === 'nav-wrong-hash') result.page.navigation.contentHash = 'f'.repeat(64)
  if (mode === 'nav-wrong-snapshot') result.page.navigation.snapshotId = 'e'.repeat(64)
}
if (mode !== 'no-result') parentPort.postMessage(result)
if (mode === 'duplicate') parentPort.postMessage(result)
parentPort.close()
