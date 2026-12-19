// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const fixtureRoot = path.resolve(__dirname, '../fixtures/legacy-0.1.0')
const bookId = '11111111-1111-4111-8111-111111111111'

describe('旧版升级样书夹具', () => {
  it('正文保持 LF 字节，并与 library.json 声明的长度和摘要一致', () => {
    const library = JSON.parse(readFileSync(path.join(fixtureRoot, 'library.json'), 'utf8')) as {
      books: Array<{ id: string; contentHash: string; contentLength: number }>
    }
    const book = library.books.find((entry) => entry.id === bookId)
    const bytes = readFileSync(path.join(fixtureRoot, 'books', bookId, 'content.txt'))
    const text = bytes.toString('utf8')
    expect(book).toBeDefined()
    expect(bytes.includes(0x0d)).toBe(false)
    expect(text.length).toBe(book!.contentLength)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(book!.contentHash)
  })
})
