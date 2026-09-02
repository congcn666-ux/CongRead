import { describe, expect, it } from 'vitest'
import type { Book } from '../../src/shared/models'
import {
  DEFAULT_FONT_SIZE,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  calculatePercentage,
  clampFontSize,
  normalizeProgress,
  parseLibraryData,
  sortBooksByRecent,
} from '../../src/shared/models'

function createBook(id: string, importedAt: string, lastReadAt: string | null): Book {
  return {
    id,
    title: id,
    originalFileName: `${id}.txt`,
    originalPath: `C:\\books\\${id}.txt`,
    sourceEncoding: 'utf-8',
    contentHash: id.padEnd(64, '0'),
    contentLength: 100,
    importedAt,
    lastReadAt,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
  }
}

describe('共享领域模型', () => {
  it('约束字号并处理非法值', () => {
    expect(clampFontSize(4)).toBe(MIN_FONT_SIZE)
    expect(clampFontSize(80)).toBe(MAX_FONT_SIZE)
    expect(clampFontSize(Number.NaN)).toBe(DEFAULT_FONT_SIZE)
  })

  it('计算并约束进度百分比', () => {
    expect(calculatePercentage(-1, 100)).toBe(0)
    expect(calculatePercentage(33, 100)).toBe(33)
    expect(calculatePercentage(101, 100)).toBe(100)
    expect(calculatePercentage(1, 0)).toBe(0)
    expect(normalizeProgress({ anchorOffset: 120, percentage: 120, updatedAt: null }, 100)).toEqual({
      anchorOffset: 100,
      percentage: 100,
      updatedAt: null,
    })
  })

  it('按实际最近时间排列书架', () => {
    const older = createBook('older', '2025-01-01T00:00:00.000Z', null)
    const recent = createBook('recent', '2025-01-02T00:00:00.000Z', '2025-03-01T00:00:00.000Z')
    expect(sortBooksByRecent([older, recent]).map((book) => book.id)).toEqual(['recent', 'older'])
  })

  it('拒绝结构损坏或版本未知的书架数据', () => {
    expect(parseLibraryData({ schemaVersion: 99, books: [] })).toBeNull()
    expect(parseLibraryData({ schemaVersion: 1, books: [{ title: '缺字段' }] })).toBeNull()
    expect(parseLibraryData({ schemaVersion: 1, books: [] })).toEqual({ schemaVersion: 1, books: [] })
  })
})

