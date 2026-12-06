import type { SearchIndexStatus } from '../../shared/search/contracts'
import { isSearchIndexStatus } from '../../shared/search/validation'

interface StatusLookup {
  bookId: string
  isCurrent(): boolean
  resolve(status: SearchIndexStatus | null): void
}

let active = false
let pending: StatusLookup | null = null

// The status bridge has no cancel call. Keep one transport and one replaceable lookup
// across panel/book lifetimes, while letting ordinary queries use their own dispatcher.
export function requestSearchIndexStatus(bookId: string, isCurrent: () => boolean): Promise<SearchIndexStatus | null> {
  return new Promise((resolve) => {
    pending?.resolve(null)
    pending = { bookId, isCurrent, resolve }
    pump()
  })
}

function pump() {
  if (active || !pending) return
  const lookup = pending
  pending = null
  if (!lookup.isCurrent()) { lookup.resolve(null); return }
  active = true
  void run(lookup)
}

async function run(lookup: StatusLookup) {
  try {
    const result = await window.congRead.search.status({ schemaVersion: 1, bookId: lookup.bookId })
    lookup.resolve(result.ok && isSearchIndexStatus(result.value) ? result.value : null)
  } catch {
    lookup.resolve(null)
  } finally {
    active = false
    pump()
  }
}
