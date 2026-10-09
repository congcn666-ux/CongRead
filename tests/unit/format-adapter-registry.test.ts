// @vitest-environment node
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { BookFormat } from '../../src/shared/domain'
import type { Locator, TxtLocator } from '../../src/shared/locator'
import {
  BookFormatAdapterRegistry, FormatAdapterRegistrationError, MAX_IMPORT_HEADER_BYTES,
  type BookFormatAdapter, type ImportedBook, type ImportContext, type ImportSource,
  type ProbeResult, type ResolvedPosition, type SearchDocument,
} from '../../src/main/formats'
import { ImportError } from '../../src/main/services/import/errors'

function initialLocator(format: BookFormat): Locator {
  switch (format) {
    case 'txt': return { schemaVersion: 1, format, offset: 0 }
    case 'epub': return { schemaVersion: 1, format, cfi: 'epubcfi(/6/2!/4/1:0)', spineIndex: 0 }
    case 'pdf': return { schemaVersion: 1, format, pageIndex: 0 }
  }
}

function fakeAdapter(format: BookFormat): BookFormatAdapter {
  return {
    format,
    probe: vi.fn(async () => ({ matched: true, format })),
    import: vi.fn(async () => ({ format, title: '自建样书', author: null, description: null,
      sourceEncoding: null, contentLength: 1, initialLocator: initialLocator(format), assets: [] })),
    getNavigation: vi.fn(async () => []),
    async *getSearchDocuments(bookId) {
      yield { id: 'document-1', bookId, text: '自建文字', locator: initialLocator(format) }
    },
    resolveLocator: vi.fn(async (_bookId, locator) => locator),
  }
}

const source: ImportSource = {
  filePath: 'C:/main-only/source.txt', fileName: 'source.txt', byteLength: 1, header: new Uint8Array([65]),
}
const context: ImportContext = {
  temporaryDirectory: 'C:/main-only/work', signal: new AbortController().signal, reportProgress: () => undefined,
}

describe('格式适配器契约与实例注册表', () => {
  it('契约使用格式匹配的 Locator，探测与解析分离，文件头预算明确', () => {
    expectTypeOf<ImportedBook<'txt'>['initialLocator']>().toEqualTypeOf<TxtLocator>()
    expectTypeOf<ResolvedPosition<'txt'>>().toEqualTypeOf<TxtLocator>()
    expectTypeOf<ReturnType<BookFormatAdapter<'txt'>['probe']>>().toEqualTypeOf<Promise<ProbeResult<'txt'>>>()
    expectTypeOf<ReturnType<BookFormatAdapter<'txt'>['getSearchDocuments']>>()
      .toEqualTypeOf<AsyncIterable<SearchDocument<'txt'>>>()
    expect(MAX_IMPORT_HEADER_BYTES).toBe(4096)
  })

  it('空注册表与新实例不宣称支持尚未注册的格式，未知格式稳定失败', () => {
    const registry = new BookFormatAdapterRegistry()
    expect(registry.listFormats()).toEqual([])
    expect(registry.has('txt')).toBe(false)
    expect(registry.has('../source.txt')).toBe(false)
    expect(() => registry.get('txt')).toThrow(ImportError)
    expect(() => registry.get('mobi' as never)).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_FORMAT' }))
    registry.register(fakeAdapter('txt'))
    expect(new BookFormatAdapterRegistry().has('txt')).toBe(false)
  })

  it('仅通过显式白名单注册格式，列表顺序固定且冻结', () => {
    const registry = new BookFormatAdapterRegistry([fakeAdapter('pdf'), fakeAdapter('txt'), fakeAdapter('epub')])
    const formats = registry.listFormats()
    expect(formats).toEqual(['txt', 'epub', 'pdf'])
    expect(Object.isFrozen(formats)).toBe(true)
    for (const format of formats) {
      expect(registry.has(format)).toBe(true)
      expect(registry.get(format).format).toBe(format)
      expect(Object.isFrozen(registry.get(format))).toBe(true)
    }
  })

  it('重复注册不会覆盖原适配器，注册本身不执行探测或导入', async () => {
    const original = fakeAdapter('txt'), replacement = fakeAdapter('txt')
    const registry = new BookFormatAdapterRegistry([original])
    expect(original.probe).not.toHaveBeenCalled(); expect(original.import).not.toHaveBeenCalled()
    expect(() => registry.register(replacement)).toThrow(expect.objectContaining({ code: 'DUPLICATE_FORMAT' }))
    await expect(registry.get('txt').probe(source)).resolves.toEqual({ matched: true, format: 'txt' })
    expect(original.probe).toHaveBeenCalledOnce(); expect(replacement.probe).not.toHaveBeenCalled()
  })

  it('拒绝错误格式、不完整方法和抛异常的 getter，不留下半注册或泄露异常细节', () => {
    const registry = new BookFormatAdapterRegistry([fakeAdapter('txt')])
    const invalid = [
      null, [], { ...fakeAdapter('epub'), format: 'mobi' },
      { ...fakeAdapter('epub'), import: undefined }, { ...fakeAdapter('epub'), getSearchDocuments: 1 },
      Object.defineProperty(fakeAdapter('epub'), 'probe', { get() { throw new Error('private-book C:/secret') } }),
    ]
    for (const candidate of invalid) {
      let caught: unknown
      try { registry.register(candidate as never) } catch (error) { caught = error }
      expect(caught).toBeInstanceOf(FormatAdapterRegistrationError)
      expect(caught).toMatchObject({ code: 'INVALID_ADAPTER' })
      expect(String(caught)).not.toMatch(/private-book|secret/u)
      expect(registry.listFormats()).toEqual(['txt'])
    }
  })

  it('捕获注册时的方法且保留 this，逐个转发输入、取消信号及异步搜索文档', async () => {
    class Adapter {
      readonly format = 'txt' as const
      #calls = 0
      async probe(input: ImportSource): Promise<ProbeResult<'txt'>> {
        this.#calls += 1; expect(input).toBe(source); return { matched: true, format: this.format }
      }
      async import(input: ImportSource, current: ImportContext): Promise<ImportedBook<'txt'>> {
        this.#calls += 1; expect(input).toBe(source); expect(current).toBe(context)
        expect(current.signal).toBe(context.signal)
        return { format: this.format, title: '样书', author: null, description: null,
          sourceEncoding: 'utf-8', contentLength: 1, initialLocator: initialLocator('txt') as TxtLocator, assets: [] }
      }
      async getNavigation(bookId: string) { this.#calls += 1; expect(bookId).toBe('book-1'); return [] }
      async *getSearchDocuments(bookId: string): AsyncIterable<SearchDocument<'txt'>> {
        this.#calls += 1
        yield { id: 'text-1', bookId, text: '正文', locator: { schemaVersion: 1, format: 'txt', offset: 0 } }
      }
      async resolveLocator(bookId: string, locator: TxtLocator) {
        this.#calls += 1; expect(bookId).toBe('book-1'); return locator
      }
      calls() { return this.#calls }
    }
    const original = new Adapter(), registry = new BookFormatAdapterRegistry([original])
    const registered = registry.get('txt')
    original.probe = async () => { throw new Error('replacement must not run') }
    await registered.probe(source)
    await registered.import(source, context)
    await registered.getNavigation('book-1')
    const documents: SearchDocument[] = []
    for await (const document of registered.getSearchDocuments('book-1')) documents.push(document)
    const locator = initialLocator('txt')
    await expect(registered.resolveLocator('book-1', locator)).resolves.toBe(locator)
    expect(documents).toEqual([{ id: 'text-1', bookId: 'book-1', text: '正文', locator }])
    expect(original.calls()).toBe(5)
  })
})
