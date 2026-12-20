import { primaryBookFile } from './book-files'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { confirmMergePlan } from './merge-plan'

export type Decisions = ReturnType<typeof confirmMergePlan>
type Row = Record<string, SQLOutputValue>
export interface Resource { source: string; target: string }

export function planResources(source: DatabaseSync, decisions: Decisions, checksums: Readonly<Record<string, string>>) {
  const files: Resource[] = []
  const covers = new Map<string, string>()
  const book = source.prepare('SELECT format, cover_asset_id FROM books WHERE id=?')
  const assets = source.prepare('SELECT * FROM assets WHERE book_id=? AND id IN (?,?)')
  for (const { item, prefer } of decisions) {
    const id = item.incoming.id
    const row = book.get(id)!
    if (item.kind === 'new') {
      const primary = primaryBookFile(row.format)
      if (!primary) throw new Error('书籍格式不受支持。')
      for (const file of row.format === 'txt' ? [primary, 'source.bin'] : [primary]) {
        const name = 'books/' + id + '/' + file
        if (checksums[name]) files.push({ source: name, target: 'books/' + item.targetId + '/' + file })
      }
    }
    if (prefer !== 'incoming') continue
    const old = row.cover_asset_id
    if (!old) continue
    const next = randomUUID()
    const pair = assets.all(id, old, old + '-thumb')
    if (pair.length !== 2) throw new Error('备份封面缺少配套缩略图。')
    for (const asset of pair) {
      const thumb = asset.kind === 'thumbnail'
      const ext = thumb ? '-thumb.png' : asset.media_type === 'image/jpeg' ? '.jpg' : '.png'
      if (asset.relative_path !== 'covers/' + old + ext) throw new Error('备份封面路径无效。')
      files.push({ source: String(asset.relative_path), target: 'covers/' + next + ext })
    }
    covers.set(id, next)
  }
  return { files, covers }
}

export function mergeData(db: DatabaseSync, source: DatabaseSync, decisions: Decisions,
  resources: ReturnType<typeof planResources>) {
  const empty = !db.prepare('SELECT 1 FROM books LIMIT 1').get()
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  function insert(table: string, row: Row, suffix = '') {
    const key = table + suffix
    let stmt = statements.get(key)
    if (!stmt) {
      // Columns are in the same migration-verified order on both connections.
      stmt = db.prepare('INSERT INTO ' + table + ' VALUES (' + Object.keys(row).map(() => '?').join(',') + ') ' + suffix)
      statements.set(key, stmt)
    }
    stmt.run(...Object.values(row))
  }
  function freeId(table: string, id: SQLOutputValue) {
    return db.prepare('SELECT 1 FROM ' + table + ' WHERE id=?').get(id) ? randomUUID() : String(id)
  }
  const tags = new Map<string, string>()
  for (const tag of source.prepare('SELECT * FROM tags').iterate()) {
    const match = db.prepare('SELECT id FROM tags WHERE name=? COLLATE NOCASE').get(tag.name!)
    const id = match ? String(match.id) : freeId('tags', tag.id!)
    if (!match) insert('tags', { ...tag, id })
    tags.set(String(tag.id), id)
  }
  if (empty) {
    const settings = source.prepare('SELECT * FROM reader_settings').get()
    if (settings) {
      db.exec('DELETE FROM reader_settings')
      insert('reader_settings', settings)
    }
  }
  const paths = new Map(resources.files.map(file => [file.source, file.target]))
  for (const { item, prefer } of decisions) {
    const id = item.targetId
    const from = item.incoming.id
    const book = source.prepare('SELECT * FROM books WHERE id=?').get(from)!
    const rows = (table: string) => source.prepare('SELECT * FROM ' + table + ' WHERE book_id=?').iterate(from)
    const chapters = new Map<string, string>()
    if (item.kind === 'new') {
      insert('books', { ...book, id, original_path: null, cover_asset_id: null })
      for (const row of rows('chapters')) chapters.set(String(row.id), freeId('chapters', row.id!))
      for (const row of rows('chapters')) {
        insert('chapters', { ...row, book_id: id, id: chapters.get(String(row.id))!,
          parent_id: row.parent_id === null ? null : chapters.get(String(row.parent_id))! })
      }
      for (const table of ['reading_progress', 'chapter_analyses', 'chapter_hidden_choices']) {
        for (const row of rows(table)) insert(table, { ...row, book_id: id })
      }
      for (const row of rows('chapter_hidden_state')) {
        insert('chapter_hidden_state', { ...row, book_id: id },
          'ON CONFLICT(book_id) DO UPDATE SET revision=excluded.revision,choice_count=excluded.choice_count')
      }
    }
    if (prefer === 'incoming') {
      const coverId = resources.covers.get(from) ?? null
      if (coverId) for (const row of rows('assets')) {
        const relative = paths.get(String(row.relative_path))
        if (relative) insert('assets', { ...row, book_id: id, relative_path: relative,
          id: row.kind === 'thumbnail' ? coverId + '-thumb' : coverId })
      }
      db.prepare('UPDATE books SET title=?,author=?,description=?,deleted_at=?,cover_asset_id=? WHERE id=?')
        .run(book.title!, book.author!, book.description!, book.deleted_at!, coverId, id)
    }
    for (const row of rows('book_tags')) {
      insert('book_tags', { ...row, book_id: id, tag_id: tags.get(String(row.tag_id))! }, 'ON CONFLICT DO NOTHING')
    }
    for (const table of ['annotations', 'reading_sessions']) {
      for (const row of rows(table)) {
        const existing = db.prepare('SELECT book_id FROM ' + table + ' WHERE id=?').get(row.id!)
        if (existing?.book_id === id) continue
        const next: Row = { ...row, book_id: id, id: existing ? randomUUID() : row.id! }
        if (table === 'annotations') next.chapter_id = chapters.get(String(row.chapter_id)) ?? null
        insert(table, next, 'ON CONFLICT DO NOTHING')
      }
    }
  }
}
