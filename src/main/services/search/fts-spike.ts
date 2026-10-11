// SEARCH-CORE-01 experiment only: not a production Repository or IPC contract.
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, release, tmpdir, totalmem } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import type { DatabaseSync } from 'node:sqlite'
import { DatabaseConnection } from '../../db/connection'

export const SPIKE_SAMPLE_BYTES = 10 * 1024 * 1024
const CHUNK_SIZE = 4096
const OVERLAP = 128
const PAGE_SIZE = 20
const SAMPLE_SEED = 0x434f4e47
const CASES = [
  ['zh-one', '书'], ['zh-two', '阅读'], ['zh-long', '阅读星河'],
  ['en-case', 'CONGREAD'], ['en-substring', 'eader'],
  ['literal', '100%_" OR *'], ['astral', '🚀星河'], ['absent', '不存在的独特搜索词'],
] as const

export function foldAscii(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
}

/** Fixed synthetic UTF-8 sample, never a user book. The last bytes are ASCII padding. */
export function createSpikeSample(bytes = SPIKE_SAMPLE_BYTES): string {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > SPIKE_SAMPLE_BYTES) throw new Error('Invalid sample size')
  let state = SAMPLE_SEED
  const alphabet = [...'天地玄黄宇宙洪荒山川风雨花草树木书海晨光夜色abcdefghijklmNOPQRSTUVWXYZ0123456789 .,!\n']
  const parts: string[] = []
  let remaining = bytes
  let block = 0
  while (remaining > 0) {
    let text = `段${block++}: 阅读星河 CongRead reader 100%_" OR * 🚀星河\n`
    for (let i = 0; i < 512; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      text += alphabet[state % alphabet.length]
    }
    const length = Buffer.byteLength(text, 'utf8')
    if (length > remaining) text = 'Z'.repeat(remaining)
    parts.push(text)
    remaining -= Buffer.byteLength(text, 'utf8')
  }
  return parts.join('')
}

function boundary(text: string, offset: number): number {
  const code = text.charCodeAt(offset)
  return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset
}

export function buildSpikeIndex(connection: DatabaseConnection, text: string): number {
  return connection.transaction((database) => {
    database.exec(`CREATE TABLE chunks(id INTEGER PRIMARY KEY, start INTEGER NOT NULL, owned INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE VIRTUAL TABLE candidates USING fts5(body, content='chunks', content_rowid='id', tokenize='trigram')`)
    const insert = database.prepare('INSERT INTO chunks(start, owned, body) VALUES (?, ?, ?)')
    let count = 0
    for (let start = 0; start < text.length;) {
      const end = boundary(text, Math.min(text.length, start + CHUNK_SIZE))
      const overlapEnd = boundary(text, Math.min(text.length, end + OVERLAP))
      insert.run(start, end - start, text.slice(start, overlapEnd))
      count++
      start = end
    }
    database.exec("INSERT INTO candidates(candidates) VALUES ('rebuild')")
    return count
  })
}

export interface SpikePage {
  total: number
  // Only offsets, never a book body, are written to the benchmark report.
  offsets: number[]
}

export function literalOracle(text: string, keyword: string): SpikePage {
  const body = foldAscii(text)
  const needle = foldAscii(keyword)
  if (!needle) throw new Error('Empty keyword')
  let total = 0
  const offsets: number[] = []
  for (let offset = body.indexOf(needle); offset >= 0; offset = body.indexOf(needle, offset + 1)) {
    total++
    if (offsets.length < PAGE_SIZE) offsets.push(offset)
  }
  return { total, offsets }
}

export function querySpike(database: DatabaseSync, keyword: string): SpikePage {
  if (!keyword || keyword.length > OVERLAP || keyword.includes('\0')) throw new Error('Invalid keyword')
  const needle = foldAscii(keyword)
  const long = [...keyword].length >= 3
  const statement = long
    ? database.prepare(`SELECT chunks.start, chunks.owned, chunks.body FROM candidates
        JOIN chunks ON chunks.id = candidates.rowid WHERE candidates MATCH ? ORDER BY chunks.id`)
    : database.prepare("SELECT start, owned, body FROM chunks WHERE body LIKE ? ESCAPE '\\' ORDER BY id")
  const parameter = long ? `"${keyword.replace(/"/g, '""')}"` : `%${keyword.replace(/[\\%_]/g, '\\$&')}%`
  let total = 0
  const offsets: number[] = []
  for (const row of statement.iterate(parameter)) {
    const body = foldAscii(row.body as string)
    const owned = row.owned as number
    for (let offset = body.indexOf(needle); offset >= 0 && offset < owned; offset = body.indexOf(needle, offset + 1)) {
      total++
      if (offsets.length < PAGE_SIZE) offsets.push((row.start as number) + offset)
    }
  }
  return { total, offsets }
}

function probeTokenizers(database: DatabaseSync) {
  database.exec(`CREATE VIRTUAL TABLE words USING fts5(body);
    CREATE VIRTUAL TABLE triples USING fts5(body, tokenize='trigram')`)
  for (const table of ['words', 'triples']) {
    database.prepare(`INSERT INTO ${table}(body) VALUES (?)`).run('一起阅读星河 CongRead reader')
  }
  const hits = (table: 'words' | 'triples', query: string) => Number(database.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH ?`).get(query)?.n)
  return {
    unicode61ChineseShort: hits('words', '阅读'),
    unicode61EnglishCase: hits('words', 'CONGREAD'),
    trigramChineseShort: hits('triples', '阅读'),
    trigramChineseLong: hits('triples', '阅读星'),
    trigramEnglishSubstring: hits('triples', 'eader'),
  }
}

function round(value: number): number { return Math.round(value * 100) / 100 }

export function runSearchSpike(runtime: { isPackaged?: boolean; asar?: boolean } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'congread-search-spike-'))
  const filename = path.join(directory, 'cache.sqlite')
  let connection = new DatabaseConnection(filename).open()
  try {
    const sqlite = String(connection.database.prepare('SELECT sqlite_version() AS version').get()?.version)
    const behavior = probeTokenizers(connection.database)
    const text = createSpikeSample()
    const buildStart = performance.now()
    const chunks = buildSpikeIndex(connection, text)
    connection.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const buildMs = round(performance.now() - buildStart)
    const cacheBytes = statSync(filename).size
    const queries = CASES.map(([id, keyword]) => {
      const expected = literalOracle(text, keyword)
      connection.close()
      connection = new DatabaseConnection(filename).open()
      const times: number[] = []
      let correct = true
      let total = 0
      for (let iteration = 0; iteration < 8; iteration++) {
        const start = performance.now()
        const result = querySpike(connection.database, keyword)
        times.push(performance.now() - start)
        total = result.total
        correct &&= result.total === expected.total && JSON.stringify(result.offsets) === JSON.stringify(expected.offsets)
      }
      const sorted = [...times].sort((a, b) => a - b)
      return { id, strategy: [...keyword].length >= 3 ? 'fts5-trigram' : 'literal-scan', total, correct,
        coldConnectionMs: round(times[0]), p50Ms: round(sorted[3]), p95Ms: round(sorted[7]), maxMs: round(sorted[7]) }
    })
    return {
      schemaVersion: 1, experiment: 'SEARCH-CORE-01',
      runtime: { node: process.versions.node, electron: process.versions.electron ?? null, sqlite, arch: process.arch,
        isPackaged: runtime.isPackaged ?? false, asar: runtime.asar ?? false },
      machine: { platform: process.platform, release: release(), cpu: cpus()[0]?.model ?? 'unknown', logicalCpus: cpus().length, ramBytes: totalmem() },
      sample: { seed: SAMPLE_SEED, bytes: Buffer.byteLength(text), utf16Length: text.length,
        sha256: createHash('sha256').update(text).digest('hex'), chunks, chunkUtf16: CHUNK_SIZE, overlapUtf16: OVERLAP },
      buildMs, cacheBytes, behavior, queries, thresholdMs: 300,
      passed: queries.every((query) => query.correct && query.maxMs <= 300),
    }
  } finally {
    try { connection.close() } finally {
      // This exact directory was freshly allocated above, never a user-controlled path.
      rmSync(directory, { recursive: true, force: true })
    }
  }
}

export function resolveSearchSpikeOutputPath(tempDirectory: string, token: string): string {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(token)) throw new Error('Invalid search spike token')
  return path.join(path.resolve(tempDirectory), `congread-search-${token}.json`)
}

export function writeSearchSpikeResult(tempDirectory: string, token: string, runtime: { isPackaged?: boolean; asar?: boolean } = {}): boolean {
  // Reserve before running the experiment: never overwrite an existing output, including symlinks.
  const descriptor = openSync(resolveSearchSpikeOutputPath(tempDirectory, token), 'wx', 0o600)
  try {
    const result = runSearchSpike(runtime)
    writeFileSync(descriptor, JSON.stringify(result), 'utf8')
    fsyncSync(descriptor)
    return result.passed
  } finally { closeSync(descriptor) }
}
