// @vitest-environment node
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseChapterWorkerInput, parseChapterWorkerMessage, MAX_CHAPTER_CANONICAL_BYTES } from '../../src/main/services/chapters/worker-protocol'
import { analyzeTxtChapters } from '../../src/main/services/chapters/outline'

const bookId = '11111111-1111-4111-8111-111111111111'
const input = () => ({ schemaVersion: 1, userData: path.resolve('synthetic-data'), bookId,
  contentHash: 'a'.repeat(64), contentLength: 8, cancellation: new SharedArrayBuffer(4) })
const complete = () => ({ type: 'complete', result: { bookId, contentHash: 'a'.repeat(64), outline: analyzeTxtChapters('第一章 起点'),
  source: { dev: '1', ino: '2', size: 18, mtimeNs: '123', ctimeNs: '124', folderDev: '1', folderIno: '3' } } })

describe('F01-05C2 有界章节线程协议', () => {
  it('精确请求及响应冻结并脱离输入，不包含任意正文或错误字段', () => {
    const request = input(), source = complete(), parsed = parseChapterWorkerMessage(source)
    expect(parseChapterWorkerInput(request)).toEqual(request)
    expect(Object.isFrozen(parseChapterWorkerInput(request))).toBe(true)
    expect(parsed).toEqual(source)
    expect(Object.isFrozen(parsed)).toBe(true)
    if (parsed.type !== 'complete') throw new Error('expected complete')
    expect(Object.isFrozen(parsed.result)).toBe(true)
    expect(Object.isFrozen(parsed.result.source)).toBe(true)
    source.result.source.ino = '9'
    expect(parsed.result.source.ino).toBe('2')
    expect(parseChapterWorkerMessage({ type: 'failed' })).toEqual({ type: 'failed' })
    expect(parseChapterWorkerMessage({ type: 'cancelled' })).toEqual({ type: 'cancelled' })
  })
  it.each([null, [], {}, { ...input(), extra: 'secret' }, { ...input(), schemaVersion: 2 }, { ...input(), bookId: '../escape' },
    { ...input(), bookId: bookId + '\n' }, { ...input(), contentHash: 'a'.repeat(64) + '\n' },
    { ...input(), contentLength: -1 }, { ...input(), contentLength: 1.5 }, { ...input(), contentLength: 2 ** 31 },
    { ...input(), userData: 'relative' }, { ...input(), userData: path.resolve('synthetic-data') + '\0' },
    { ...input(), cancellation: new ArrayBuffer(4) }, { ...input(), cancellation: new SharedArrayBuffer(8) },
  ])('拒绝非法输入 %#', (value) => { expect(() => parseChapterWorkerInput(value)).toThrow() })

  it.each([{ type: 'progress', completedUnits: 0, totalUnits: 1 }, { type: 'progress', completedUnits: 80, totalUnits: 80 }])('合法进度 %j', (value) => {
    expect(parseChapterWorkerMessage(value)).toEqual(value)
  })
  it.each([null, [], {}, { type: 'failed', message: 'private' }, { type: 'cancelled', stack: 'private' },
    { type: 'progress', completedUnits: -1, totalUnits: 1 }, { type: 'progress', completedUnits: 2, totalUnits: 1 },
    { type: 'progress', completedUnits: 0, totalUnits: 0 }, { type: 'progress', completedUnits: 1.5, totalUnits: 2 },
    { type: 'progress', completedUnits: 0, totalUnits: 2 ** 31 }, { type: 'progress', completedUnits: 0, totalUnits: 1, body: 'secret' },
    { type: 'complete', result: null }, { ...complete(), body: 'secret' },
  ])('拒绝非法消息 %#', (value) => { expect(() => parseChapterWorkerMessage(value)).toThrow() })

  it('身份字段不接受数字、末尾换行、超长值或越界体积；目录仍严格验证', () => {
    for (const field of ['dev', 'ino', 'mtimeNs', 'ctimeNs', 'folderDev', 'folderIno']) {
      for (const bad of [1, '-1', '1\n', '1'.repeat(31), '01']) {
        const message = complete(); Object.assign(message.result.source, { [field]: bad })
        expect(() => parseChapterWorkerMessage(message)).toThrow()
      }
    }
    const oversized = complete(); oversized.result.source.size = MAX_CHAPTER_CANONICAL_BYTES + 1
    expect(() => parseChapterWorkerMessage(oversized)).toThrow()
    const badOutline = complete(); Object.assign(badOutline.result, { outline: { ...badOutline.result.outline, chapters: [null] } })
    expect(() => parseChapterWorkerMessage(badOutline)).toThrow()
  })
})
