// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { buildSpikeIndex, createSpikeSample, foldAscii, literalOracle, querySpike, resolveSearchSpikeOutputPath, runSearchSpike, writeSearchSpikeResult } from '../../src/main/services/search/fts-spike'

describe('SEARCH-CORE-01 FTS5 实际行为', () => {
  it('中文短词、英文子串、字面运算符和非 BMP 均与原文扫描一致，边界不重复计数', () => {
    const connection = new DatabaseConnection(':memory:').open()
    try {
      const text = `${'前'.repeat(4094)}🚀阅读星河 CongRead reader 100%_" OR * 阅读\n${'后'.repeat(4090)}🚀星河`
      buildSpikeIndex(connection, text)
      for (const keyword of ['阅', '阅读', '阅读星河', 'CONGREAD', 'eader', '100%_" OR *', '🚀星河', '🚀阅读', '前前', '%', '_', 'OR', '"', '*', '\\', '缺失']) {
        expect(querySpike(connection.database, keyword), keyword).toEqual(literalOracle(text, keyword))
      }
      expect(querySpike(connection.database, '阅读').total).toBe(2)
      expect(querySpike(connection.database, '前前').offsets).toHaveLength(20)
    } finally { connection.close() }
  })

  it('空词、NUL 和超过重叠窗口的词拒绝执行，不把 FTS 语法当作查询', () => {
    const connection = new DatabaseConnection(':memory:').open()
    try {
      buildSpikeIndex(connection, 'safe body')
      for (const keyword of ['', '\0', 'a'.repeat(129)]) expect(() => querySpike(connection.database, keyword)).toThrow('Invalid keyword')
      expect(querySpike(connection.database, '" OR *').total).toBe(0)
    } finally { connection.close() }
  })

  it('只折叠 ASCII 大小写且保留 UTF-16 定位', () => {
    expect(foldAscii('ABCÉİ🚀')).toBe('abcÉİ🚀')
    const connection = new DatabaseConnection(':memory:').open()
    try {
      buildSpikeIndex(connection, 'École école 🚀ABC')
      expect(querySpike(connection.database, 'École')).toEqual({ total: 1, offsets: [0] })
      expect(querySpike(connection.database, 'abc').offsets).toEqual([14])
    } finally { connection.close() }
  })

  it('样本确定、精确 UTF-8 字节数，无用户输入或坏代理对', () => {
    const first = createSpikeSample(16_384)
    expect(first).toBe(createSpikeSample(16_384))
    expect(Buffer.byteLength(first)).toBe(16_384)
    expect(first).toBe(Buffer.from(first).toString('utf8'))
    for (const bytes of [0, -1, 1.5, 10 * 1024 * 1024 + 1]) expect(() => createSpikeSample(bytes)).toThrow()
  })

  it('10 MiB 实际缓存从关闭后重开，全部查询与独立原文 oracle 一致', () => {
    const report = runSearchSpike()
    expect(report.sample).toMatchObject({ bytes: 10_485_760, chunks: 1533,
      sha256: '229fa1a3829836d2905234c1b3c2bf387e045f7d057bae3e269434d9730556fb' })
    expect(report.behavior).toEqual({ unicode61ChineseShort: 0, unicode61EnglishCase: 1,
      trigramChineseShort: 0, trigramChineseLong: 1, trigramEnglishSubstring: 1 })
    expect(report.queries.every((query) => query.correct)).toBe(true)
    expect(report.cacheBytes).toBeGreaterThan(report.sample.bytes)
    expect(report.queries.find((query) => query.id === 'absent')?.total).toBe(0)
    // Performance is enforced by the isolated CLI, not a noisy parallel test suite.
  }, 60_000)

  it('报告仅可写入固定临时目录中的安全 token 文件且不得覆盖现有文件', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'congread-spike-test-'))
    try {
      for (const token of ['../escape', 'a/b', 'C:\\x', '', 'a'.repeat(65), 'A', 'a\n']) {
        expect(() => writeSearchSpikeResult(directory, token)).toThrow()
      }
      const filename = resolveSearchSpikeOutputPath(directory, 'safe-01')
      expect(path.dirname(filename)).toBe(directory)
      writeFileSync(filename, 'untouched')
      expect(() => writeSearchSpikeResult(directory, 'safe-01')).toThrow()
      expect(readFileSync(filename, 'utf8')).toBe('untouched')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('测试入口仅显式开启，位于生产存储初始化之前，不加入普通启动路径', () => {
    const app = readFileSync(path.resolve('src/main/app.ts'), 'utf8')
    const entry = app.indexOf("const searchSpikeToken = process.env.CONGREAD_SEARCH_SPIKE_TOKEN")
    expect(entry).toBeGreaterThan(0)
    expect(app.slice(entry, app.indexOf('const sqliteSmokeToken', entry))).toContain("process.env.CONGREAD_E2E_MODE === '1' && searchSpikeToken")
    expect(entry).toBeLessThan(app.indexOf('const storage = await prepareApplicationStorage'))
  })
})
