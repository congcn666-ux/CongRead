import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, linkSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync, unlinkSync } from 'node:fs'
import { copyFile, open } from 'node:fs/promises'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isSafeBackupEntryPath } from '../../../shared/backup'
import type { Resource } from './merge-data'

export async function fileDigest(filename: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filename)) hash.update(chunk)
  return hash.digest('hex')
}

function directory(folder: string, create = false) {
  if (create) mkdirSync(folder, { recursive: true, mode: 0o700 })
  const stat = lstatSync(folder, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory()) throw new Error('恢复目录异常。')
  return !!stat
}

export function beginPublication(profile: string) {
  const parent = path.join(profile, 'restore-pending')
  directory(parent, true)
  const root = path.join(parent, randomUUID())
  mkdirSync(root, { mode: 0o700 })
  return root
}

export async function stageResources(root: string, source: string, files: Resource[],
  checksums: Readonly<Record<string, string>>, signal?: AbortSignal) {
  for (const file of files) {
    signal?.throwIfAborted()
    if (!isSafeBackupEntryPath(file.target) || !isSafeBackupEntryPath(file.source)) throw new Error('恢复路径无效。')
    const target = path.join(root, file.target)
    directory(path.dirname(target), true)
    await copyFile(path.join(source, file.source), target)
    const handle = await open(target, 'r+')
    try { await handle.sync() } finally { await handle.close() }
    if (await fileDigest(target) !== checksums[file.source]) throw new Error('待恢复资源摘要不一致。')
  }
}

// Hard links publish without replacing an existing file and preserve ownership evidence after a crash.
export function publishResources(profile: string, root: string, files: Resource[]) {
  const created = new Set<string>()
  for (const { target } of files) {
    const [kind, id] = target.split('/')
    directory(path.join(profile, kind), true)
    if (kind === 'books' && !created.has(id)) {
      mkdirSync(path.join(profile, kind, id))
      created.add(id)
    }
    try {
      linkSync(path.join(root, target), path.join(profile, target))
    } catch (error) {
      if (kind === 'books' && readdirSync(path.join(profile, kind, id)).length === 0) {
        rmdirSync(path.join(profile, kind, id))
      }
      throw error
    }
  }
}

export function recoverPublications(profile: string, db: DatabaseSync) {
  const parent = path.join(profile, 'restore-pending')
  if (!directory(parent)) return
  for (const name of readdirSync(parent)) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(name)) continue
    const root = path.join(parent, name)
    if (!directory(root)) continue
    function undo(relative: string) {
      if (!isSafeBackupEntryPath(relative)) return false
      const referenced = relative.startsWith('books/')
        ? db.prepare('SELECT 1 FROM books WHERE id=?').get(relative.split('/')[1])
        : db.prepare('SELECT 1 FROM assets WHERE relative_path=?').get(relative)
      if (referenced) return false
      const staged = lstatSync(path.join(root, relative), { bigint: true })
      const target = path.join(profile, relative)
      const live = lstatSync(target, { bigint: true, throwIfNoEntry: false })
      if (staged.isFile() && live?.isFile() && staged.dev === live.dev && staged.ino === live.ino) {
        unlinkSync(target)
        return true
      }
      return false
    }
    for (const kind of ['books', 'covers']) {
      const folder = path.join(root, kind)
      if (!directory(folder) || !directory(path.join(profile, kind))) continue
      for (const id of readdirSync(folder)) {
        if (kind === 'covers') { undo('covers/' + id); continue }
        const relative = 'books/' + id
        const live = path.join(profile, relative)
        if (!isSafeBackupEntryPath(relative + '/content.txt') || !directory(live) ||
          !directory(path.join(folder, id))) continue
        let owned = false
        for (const file of readdirSync(path.join(folder, id))) if (undo(relative + '/' + file)) owned = true
        if (owned && readdirSync(live).length === 0) rmdirSync(live)
      }
    }
    rmSync(root, { recursive: true, force: true })
  }
}
