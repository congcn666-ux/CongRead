import { createHash } from 'node:crypto'
import { constants, rmSync } from 'node:fs'
import { copyFile, lstat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { prepareRestoreCandidate } from './candidate'
import { mergeData, planResources } from './merge-data'
import { confirmMergePlan, type MergeChoice } from './merge-plan'
import { beginPublication, fileDigest, publishResources, recoverPublications, stageResources } from './restore-files'
import { revision, type prepareRestoreSession } from './restore-session'

type Session = Awaited<ReturnType<typeof prepareRestoreSession>>
type Phase = 'staged' | 'database' | 'published'

function fingerprint(db: DatabaseSync) {
  const hash = createHash('sha256')
  for (const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").iterate()) {
    const name = String(row.name)
    if (!/^[a-z_]+$/.test(name)) throw new Error('数据库表名异常。')
    hash.update(name)
    for (const record of db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').iterate()) {
      hash.update(JSON.stringify(record))
    }
  }
  return hash.digest('hex')
}

function check(db: DatabaseSync) {
  if (db.prepare('PRAGMA foreign_key_check').get() ||
      db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new Error('数据库校验失败。')
}

async function rollback(session: Session, backup: Awaited<ReturnType<typeof prepareRestoreCandidate>>, expected: string) {
  const db = session.connection.database
  // SQLite has rolled back the uncommitted pages. Only unlink files owned by the interrupted publication.
  recoverPublications(session.profile, db)
  check(db)
  if (fingerprint(db) !== expected) throw new Error('回滚后数据库与自动快照不符，请保留快照。')
  await verifyFiles(session, backup, true)
}

async function verifyFiles(session: Session, backup: Awaited<ReturnType<typeof prepareRestoreCandidate>>, repair: boolean) {
  for (const entry of backup.sourceManifest.entries) {
    if (entry.category === 'database') continue
    const filename = path.join(session.profile, entry.path)
    let parent = session.profile
    for (const segment of entry.path.split('/').slice(0, -1)) {
      parent = path.join(parent, segment)
      if (!(await lstat(parent)).isDirectory()) throw new Error('恢复目录异常。')
    }
    try {
      if (!(await lstat(filename)).isFile()) throw new Error('资源不是普通文件。')
    } catch (error) {
      if (!repair || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await copyFile(path.join(backup.root, entry.path), filename, constants.COPYFILE_EXCL)
    }
    if (await fileDigest(filename) !== backup.checksums[entry.path]) throw new Error('本机资源与自动快照不符。')
  }
}

const busy = new Set<string>()

export async function commitRestore(session: Session, choices: readonly MergeChoice[],
  options: { signal?: AbortSignal; onPhase?: (phase: Phase) => void } = {}) {
  const { connection, profile, plan, candidate, snapshot, version } = session
  const decisions = confirmMergePlan(plan, choices)
  if (busy.has(profile)) throw new Error('已有恢复任务。')
  busy.add(profile)
  try {
    const backup = await prepareRestoreCandidate(snapshot.archivePath, options.signal)
    try {
      const original = new DatabaseSync(backup.databasePath, { readOnly: true })
      let expected: string
      try { expected = fingerprint(original) } finally { original.close() }
      if (await fileDigest(candidate.databasePath) !== candidate.databaseDigest) throw new Error('候选数据库已改变。')
      const source = new DatabaseSync(candidate.databasePath, { readOnly: true, defensive: true, allowExtension: false })
      try {
        source.exec('PRAGMA trusted_schema=OFF')
        const resources = planResources(source, decisions, candidate.checksums)
        const root = beginPublication(profile)
        let started = false
        try {
          await stageResources(root, candidate.root, resources.files, candidate.checksums, options.signal)
          await verifyFiles(session, backup, false)
          options.onPhase?.('staged')
          options.signal?.throwIfAborted()
          connection.transaction(db => {
            if (revision(db) !== version || fingerprint(db) !== expected) throw new Error('书库已变化，请重新确认。')
            started = true
            mergeData(db, source, decisions, resources)
            check(db)
            options.onPhase?.('database')
            publishResources(profile, root, resources.files)
            options.onPhase?.('published')
          })
        } catch (error) {
          if (started) await rollback(session, backup, expected)
          else rmSync(root, { recursive: true, force: true })
          throw error
        }
        // Cleanup is retryable at startup. No error after COMMIT may be reported as a rollback.
        try { rmSync(root, { recursive: true, force: true }) } catch { /* startup recovery */ }
        return plan.counts
      } finally { source.close() }
    } finally { await backup.cleanup().catch(() => undefined) }
  } finally { busy.delete(profile) }
}
