import type { SearchPage, SearchQuery } from './contracts'
import { isSearchHash } from './validation'

/** All four token fields are ASCII. Keep the published V1 encoding byte-for-byte stable. */
export function encodeSearchCursor(generation: string, queryHash: string, offset: number): string {
  return btoa(JSON.stringify({ v: 1, g: generation, q: queryHash, o: offset }))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

export function lastSearchPageStart(total: number, pageSize: number): number {
  return total === 0 ? 0 : Math.floor((total - 1) / pageSize) * pageSize
}

/** Called after shape validation. Main knows the fingerprint; the bridge can only check consistency. */
export function searchNavigationMatches(page: SearchPage, query: SearchQuery, trustedFingerprint?: string): boolean {
  if (!query.navigation || page.state === 'unavailable') return page.navigation === undefined
  const nav = page.navigation
  if (!nav || page.total === null || page.indexGeneration === null) return false
  const start = nav.startIndex, size = query.pageSize, last = lastSearchPageStart(page.total, size)
  if (start % size !== 0 || start > last || page.items.length !== Math.min(size, page.total - start)) return false
  const checks: ReadonlyArray<readonly [string | null, number]> = [
    [query.cursor, start], [page.nextCursor, start < last ? start + size : 0],
    [nav.previousCursor, Math.max(0, start - size)], [nav.lastCursor, last],
  ]
  let fingerprint = trustedFingerprint
  for (const [token, offset] of checks) {
    if (offset === 0) {
      if (token !== null) return false
      continue
    }
    if (!token) return false
    if (fingerprint === undefined) {
      try {
        const payload: unknown = JSON.parse(atob(token.replaceAll('-', '+').replaceAll('_', '/')))
        if (!payload || typeof payload !== 'object' || !('q' in payload) || !isSearchHash(payload.q)) return false
        fingerprint = payload.q
      } catch { return false }
    }
    if (token !== encodeSearchCursor(page.indexGeneration, fingerprint, offset)) return false
  }
  return true
}
