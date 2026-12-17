import { createHash } from 'node:crypto'
import path from 'node:path'
import type { EncodingAnchor, EncodingImpact, EncodingMatch } from '../../shared/encoding'
import type { Book } from '../../shared/models'
import { runEncodingWorker } from './encoding-worker'
import { bookmarkExcerpt } from './bookmark-excerpt'
import { readCanonical, readCanonicalFile } from './search/index-processor'

export interface EncodingMigration {
  anchors: EncodingAnchor[]
  matches: EncodingMatch[]
  excerpts: Map<string, string>
  impact: EncodingImpact
  revision: string
}

// Orphaned bookmarks keep their original offset. A blocked move can block another move in turn.
export function resolveBookmarkCollisions(anchors: EncodingAnchor[], matches: EncodingMatch[]) {
  const targets = new Map<number, number[]>()
  const blocked = new Set<number>()
  matches.forEach((match, i) => {
    if (match.kind !== 'bookmark') return
    if (match.start === null) { blocked.add(anchors[i].start.offset); return }
    const group = targets.get(match.start) ?? []
    group.push(i)
    targets.set(match.start, group)
    if (group.length > 1) blocked.add(match.start)
  })
  for (const offset of blocked) {
    for (const i of targets.get(offset) ?? []) {
      matches[i] = { ...matches[i], status: 'ambiguous', start: null, confidence: 0 }
      blocked.add(anchors[i].start.offset)
    }
  }
}

export async function planEncodingMigration(userData: string, workers: string, current: Book, next: Book,
  file: string, anchors: EncodingAnchor[], signal: AbortSignal): Promise<EncodingMigration> {
  const after = anchors.length ? await readCanonicalFile(file, path.dirname(file), next, signal) : ''
  const matches = anchors.length ? await runEncodingWorker(path.join(workers, 'encoding-worker.js'),
    await readCanonical(userData, current, signal), after, anchors, signal) : []
  resolveBookmarkCollisions(anchors, matches)
  const excerpts = new Map<string, string>()
  const impact: EncodingImpact = { found: 0, ambiguous: 0, missing: 0, lowConfidence: 0, progress: 'unchanged' }
  for (const match of matches) {
    impact[match.status]++
    if (match.kind === 'bookmark' && match.start !== null) excerpts.set(match.id, bookmarkExcerpt(after, match.start))
    if (match.status === 'found' && match.confidence < 0.75) impact.lowConfidence++
    if (match.kind === 'progress') {
      impact.progress = match.start === null ? 'reset' : match.confidence < 0.75 ? 'uncertain'
        : match.start === current.progress.anchorOffset ? 'unchanged' : 'relocated'
    }
  }
  const revision = createHash('sha256').update(JSON.stringify([
    current.id, current.contentHash, current.sourceEncoding, next.contentHash, next.sourceEncoding, anchors, matches,
  ])).digest('hex')
  return { anchors, matches, excerpts, impact, revision }
}
