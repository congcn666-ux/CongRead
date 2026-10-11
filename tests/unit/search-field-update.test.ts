import { describe, expect, it } from 'vitest'
import { AppError } from '../../src/main/services/errors'
import { parseSearchFieldUpdate } from '../../src/main/services/search/contracts'

const valid = { bookId: 'book-1', contentHash: 'a'.repeat(64), expectedContentHash: 'a'.repeat(64), expectedGeneration: 'generation', fields: ['title'] }
describe('Main 增量更新契约', () => {
  it('脱离可变调用者输入并深冻结', () => {
    const mutable = { ...valid, fields: ['title'] }
    const result = parseSearchFieldUpdate(mutable)
    mutable.bookId = 'other'; mutable.fields.push('body')
    expect(result.bookId).toBe(valid.bookId); expect(result.fields).toEqual(['title'])
    expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result.fields)).toBe(true)
  })
  it.each([null, [], { ...valid, bookId: '../secret' }, { ...valid, contentHash: 'bad' },
    { ...valid, expectedContentHash: 'bad' }, { ...valid, expectedGeneration: '../secret' }, { ...valid, fields: [] },
    { ...valid, fields: ['title', 'title'] }, { ...valid, fields: ['unknown'] }, { ...valid, fields: 'title' },
    { ...valid, path: 'C:/private' }, { ...valid, contentHash: 'b'.repeat(64) }, Object.assign(new Date(), valid),
  ])('非法输入不被隐式规范化 %j', (value) => {
    expect(() => parseSearchFieldUpdate(value)).toThrow(AppError)
  })
  it('正文 hash 变化必须声明 body，允许完整八字段更新', () => {
    expect(parseSearchFieldUpdate({ ...valid, contentHash: 'b'.repeat(64), fields: ['body'] }).contentHash).toBe('b'.repeat(64))
    expect(parseSearchFieldUpdate({ ...valid, fields: ['title', 'author', 'description', 'tag', 'chapter', 'body', 'bookmark', 'note'] }).fields).toHaveLength(8)
  })
})
