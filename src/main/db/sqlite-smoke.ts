import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import path from 'node:path'

export interface SqliteSmokeResult {
  runtime: 'electron' | 'node'
  electron: string | null
  node: string
  sqlite: string
  arch: string
  isPackaged: boolean
  asar: boolean
  fts5: boolean
  query: string
}

export interface SqliteSmokeRuntime {
  isPackaged?: boolean
  asar?: boolean
}

const SQLITE_SMOKE_TOKEN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

export function resolveSqliteSmokeOutputPath(tempDirectory: string, token: string): string {
  if (!SQLITE_SMOKE_TOKEN.test(token)) {
    throw new Error('Invalid SQLite smoke output token')
  }

  const resolvedTempDirectory = path.resolve(tempDirectory)
  const outputPath = path.join(resolvedTempDirectory, `congread-sqlite-${token}.json`)
  if (path.dirname(outputPath) !== resolvedTempDirectory) {
    throw new Error('SQLite smoke output must remain inside the application temp directory')
  }
  return outputPath
}

export function writeSqliteSmokeResult(tempDirectory: string, token: string, runtime: SqliteSmokeRuntime = {}): string {
  const outputPath = resolveSqliteSmokeOutputPath(tempDirectory, token)
  writeFileSync(outputPath, JSON.stringify(runSqliteSmoke(runtime)), { encoding: 'utf8', flag: 'wx' })
  return outputPath
}

export function runSqliteSmoke(runtime: SqliteSmokeRuntime = {}): SqliteSmokeResult {
  const database = new DatabaseSync(':memory:', { allowExtension: false })
  try {
    database.exec('CREATE VIRTUAL TABLE smoke_search USING fts5(body)')
    database.prepare('INSERT INTO smoke_search(body) VALUES (?)').run('CongRead sqlite smoke')
    const row = database.prepare("SELECT body FROM smoke_search WHERE smoke_search MATCH 'sqlite'").get() as { body: string } | undefined
    const sqlite = database.prepare('SELECT sqlite_version() AS version').get() as { version: string } | undefined
    return {
      runtime: process.versions.electron ? 'electron' : 'node',
      electron: process.versions.electron ?? null,
      node: process.versions.node,
      sqlite: sqlite?.version ?? 'unknown',
      arch: process.arch,
      isPackaged: runtime.isPackaged ?? false,
      asar: runtime.asar ?? false,
      fts5: row?.body === 'CongRead sqlite smoke',
      query: row?.body ?? '',
    }
  } finally {
    database.close()
  }
}
