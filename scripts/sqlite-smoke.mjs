import { DatabaseSync } from 'node:sqlite'

const isElectron = Boolean(process.versions.electron)
let exitCode = 0
let output = ''

try {
  const database = new DatabaseSync(':memory:', { allowExtension: false })
  try {
    database.exec('CREATE VIRTUAL TABLE smoke_search USING fts5(body)')
    database.prepare('INSERT INTO smoke_search(body) VALUES (?)').run('CongRead sqlite smoke')
    const row = database.prepare("SELECT body FROM smoke_search WHERE smoke_search MATCH 'sqlite'").get()
    const sqlite = database.prepare('SELECT sqlite_version() AS version').get()
    if (row?.body !== 'CongRead sqlite smoke') throw new Error('FTS5 query failed')
    output = JSON.stringify({ runtime: isElectron ? 'electron' : 'node', node: process.versions.node, electron: process.versions.electron ?? null, sqlite: sqlite?.version ?? null, arch: process.arch, isPackaged: false, asar: false, fts5: true })
  } finally {
    database.close()
  }
} catch (error) {
  exitCode = 1
  process.stderr.write(`${error instanceof Error ? error.message : 'SQLite smoke failed'}\n`)
} finally {
  if (output) await new Promise((resolve) => process.stdout.write(output, resolve))
  if (isElectron) process.exit(exitCode)
  process.exitCode = exitCode
}
