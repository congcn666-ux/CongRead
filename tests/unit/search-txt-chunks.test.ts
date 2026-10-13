// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import { SearchRepository } from '../../src/main/services/search/repository'
import { chunkTxtDocument } from '../../src/main/services/search/txt-chunks'
import { isSearchDocument } from '../../src/main/services/search/contracts'
import type { SearchDocument } from '../../src/main/formats/contracts'
import { MAX_CANONICAL_TEXT_UNITS } from '../../src/shared/models'

const hash = 'a'.repeat(64)
function logical(text: string): SearchDocument<'txt'> {
  return { id: 'body-1', bookId: 'book-1', text, locator: { schemaVersion: 1, format: 'txt', offset: 10 } }
}
describe('SEARCH-CORE-03B1 TXT 分块', () => {
  it('非 BMP 边界完整，拥有区重组等于原文，重叠和定位满足缓存契约', () => {
    const source = logical(`${'前'.repeat(4095)}🚀${'后'.repeat(4094)}🚀星河`)
    const progress: number[] = []
    const chunks = [...chunkTxtDocument(source, hash, { reportProgress: (value, total) => { progress.push(value); expect(total).toBe(source.text.length) } })]
    expect(chunks).toHaveLength(3)
    expect(chunks.every(isSearchDocument)).toBe(true)
    expect(chunks.map((chunk) => chunk.text.slice(0, chunk.ownedLength)).join('')).toBe(source.text)
    expect(chunks.map((chunk) => chunk.locator.offset)).toEqual(chunks.map((chunk) => 10 + chunk.sourceOffset))
    expect(chunks[0].ownedLength).toBe(4095)
    expect(chunks.at(-1)?.ownedLength).toBe(chunks.at(-1)?.text.length)
    expect(progress).toEqual([0, ...chunks.map((chunk) => chunk.sourceOffset + chunk.ownedLength)])
    const connection = new DatabaseConnection(':memory:').open()
    try { expect(new SearchRepository(connection).replaceBook({ id: 'book-1', contentHash: hash }, chunks).state).toBe('ready') }
    finally { connection.close() }
  })

  it('正文 NUL/HTML 原样保存，单块、空文档、恰好边界有明确语义', () => {
    for (const text of ['', 'a\0🚀<script>literal</script>', 'x'.repeat(4096), 'x'.repeat(4097)]) {
      const chunks = [...chunkTxtDocument(logical(text), hash)]
      expect(chunks.map((chunk) => chunk.text.slice(0, chunk.ownedLength)).join('')).toBe(text)
      expect(chunks.every(isSearchDocument)).toBe(true)
    }
    expect([...chunkTxtDocument(logical(''), hash)]).toEqual([])
  })

  it('元数据保留真实锚点，源对象和 quote 后续修改不影响已生成分块', () => {
    const source = { ...logical('a'.repeat(5000)), locator: { ...logical('').locator, quote: { exact: '原锚点' } } }
    const iterator = chunkTxtDocument(source, hash, { field: 'note' })[Symbol.iterator]()
    const first = iterator.next().value!
    source.text = 'modified'; source.locator.offset = 99; source.locator.quote.exact = 'modified'
    const second = iterator.next().value!
    expect(first.locator.offset).toBe(10)
    expect(second.locator.offset).toBe(10)
    expect(second.locator.quote?.exact).toBe('原锚点')
    expect(second.text).toBe('a'.repeat(904))
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.locator.quote)).toBe(true)
    expect([...chunkTxtDocument(logical('abc'), hash)][0].id).toBe([...chunkTxtDocument(logical('abc'), hash)][0].id)
    expect([...chunkTxtDocument(logical('abc'), hash, { field: 'title' })][0].id).not.toBe([...chunkTxtDocument(logical('abc'), hash)][0].id)
  })

  it('计算前和两个分块之间可取消，不再报告完成进度', () => {
    const controller = new AbortController(), progress: number[] = []
    const iterator = chunkTxtDocument(logical('a'.repeat(9000)), hash,
      { signal: controller.signal, reportProgress: (value) => progress.push(value) })[Symbol.iterator]()
    iterator.next(); controller.abort()
    expect(() => iterator.next()).toThrow('取消')
    expect(progress).toEqual([0])
    expect(() => [...chunkTxtDocument(logical('a'), hash, { signal: controller.signal })]).toThrow('取消')
  })

  it('拒绝错格式、坏定位、非法 hash/标识、坏代理对和超长正文', () => {
    for (const source of [{ ...logical('abc'), id: '../path' }, { ...logical('abc'), locator: { schemaVersion: 1, format: 'pdf', pageIndex: 0 } },
      logical('\ud800'), { ...logical('abc'), locator: { schemaVersion: 1, format: 'txt', offset: Number.MAX_SAFE_INTEGER } }]) {
      expect(() => [...chunkTxtDocument(source as SearchDocument<'txt'>, hash)]).toThrow('输入无效')
    }
    expect(() => [...chunkTxtDocument(logical('abc'), 'bad')]).toThrow()
    expect(() => [...chunkTxtDocument(logical('中'.repeat(MAX_CANONICAL_TEXT_UNITS + 1)), hash)]).toThrow()
  })

  it('原文件上限以上的合法规范正文可分块，不整本展开结果', () => {
    const iterator = chunkTxtDocument(logical('中'.repeat(7 * 1024 * 1024)), hash)[Symbol.iterator]()
    const first = iterator.next().value
    expect(first?.text.startsWith('中')).toBe(true)
    iterator.return?.()
  })
})
