import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const fields = ['title', 'author', 'description', 'coverHash', 'trashed'] as const
type ConflictField = typeof fields[number]
interface BookSummary {
  readonly id: string
  readonly contentHash: string
  readonly title: string
  readonly author: string | null
  readonly description: string | null
  readonly coverHash: string | null
  readonly trashed: boolean
}

export type MergeItem = {
  readonly incoming: BookSummary
  readonly targetId: string
} & (
  | { readonly kind: 'new' }
  | { readonly kind: 'duplicate'; readonly local: BookSummary }
  | { readonly kind: 'conflict'; readonly local: BookSummary; readonly differences: readonly ConflictField[] }
)

const projection = `SELECT b.id, b.content_hash AS contentHash, b.title, b.author, b.description,
  a.content_hash AS coverHash, b.deleted_at IS NOT NULL AS trashed
  FROM books b LEFT JOIN assets a ON a.id=b.cover_asset_id AND a.book_id=b.id`

function summary(row: Record<string, unknown>): BookSummary {
  return Object.freeze({ ...row, trashed: row.trashed === 1 }) as BookSummary
}

/** Caller holds a consistent read transaction. Only the incoming library is enumerated. */
export function buildMergePlan(local: DatabaseSync, databasePath: string) {
  const source = new DatabaseSync(databasePath, { readOnly: true, allowExtension: false, defensive: true })
  try {
    source.exec('PRAGMA trusted_schema=OFF')
    const match = local.prepare(projection + ' WHERE b.content_hash=?')
    const reserved = new Set<string>()
    for (const row of local.prepare('SELECT id FROM books').iterate()) reserved.add(String(row.id).toLowerCase())
    const items: MergeItem[] = []
    const counts = { new: 0, duplicate: 0, conflict: 0 }
    for (const row of source.prepare(projection + ' ORDER BY b.content_hash').iterate()) {
      const incoming = summary(row)
      const existing = match.get(incoming.contentHash)
      let item: MergeItem
      if (!existing) {
        let targetId = incoming.id
        while (reserved.has(targetId.toLowerCase())) targetId = randomUUID()
        reserved.add(targetId.toLowerCase())
        item = { kind: 'new', incoming, targetId }
      } else {
        const book = summary(existing)
        const differences = fields.filter(key => incoming[key] !== book[key])
        const pair = { incoming, local: book, targetId: book.id }
        item = differences.length
          ? { ...pair, kind: 'conflict', differences: Object.freeze(differences) }
          : { ...pair, kind: 'duplicate' }
      }
      counts[item.kind]++
      items.push(Object.freeze(item))
    }
    return Object.freeze({ counts: Object.freeze(counts), items: Object.freeze(items) })
  } finally { source.close() }
}

export type MergePlan = ReturnType<typeof buildMergePlan>
export interface MergeChoice {
  readonly contentHash: string
  readonly prefer: 'local' | 'incoming'
}

/** Only decisions cross the renderer boundary. IDs and metadata come from the prepared plan. */
export function confirmMergePlan(plan: MergePlan, choices: readonly MergeChoice[]) {
  const selected = new Map(choices.map(choice => [choice.contentHash, choice.prefer]))
  if (selected.size !== choices.length || selected.size !== plan.counts.conflict) {
    throw new Error('请逐一确认冲突书籍。')
  }
  return Object.freeze(plan.items.map(item => {
    const prefer = item.kind === 'new' ? 'incoming' : item.kind === 'duplicate' ? 'local'
      : selected.get(item.incoming.contentHash)
    if (prefer !== 'local' && prefer !== 'incoming') throw new Error('书籍冲突选择无效。')
    return Object.freeze({ item, prefer })
  }))
}
