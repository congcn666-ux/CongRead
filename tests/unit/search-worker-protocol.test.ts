import { describe, expect, it } from 'vitest'
import { isIndexWorkerMessage } from '../../src/main/services/search/worker-protocol'
import { MAX_BOOK_BYTES } from '../../src/shared/models'

describe('索引线程消息边界', () => {
  it('只接受有界进度和无敏感载荷的固定终态', () => {
    for (const type of ['complete', 'cancelled', 'failed']) expect(isIndexWorkerMessage({ type })).toBe(true)
    expect(isIndexWorkerMessage({ type: 'progress', completedUnits: 10, totalUnits: 20 })).toBe(true)
    expect(isIndexWorkerMessage({ type: 'progress', completedUnits: 2 * MAX_BOOK_BYTES + 1,
      totalUnits: 2 * MAX_BOOK_BYTES + 1 })).toBe(true)
    expect(isIndexWorkerMessage({ type: 'progress', completedUnits: 0, totalUnits: 4 * MAX_BOOK_BYTES + 1 })).toBe(false)
    for (const message of [null, [], { type: 'complete', body: 'private' }, { type: 'failed', error: 'path' },
      { type: 'progress', completedUnits: -1, totalUnits: 20 }, { type: 'progress', completedUnits: 30, totalUnits: 20 },
      { type: 'progress', completedUnits: 0, totalUnits: 2 ** 32 }, { type: 'progress', completedUnits: NaN, totalUnits: 20 },
      { type: 'progress', completedUnits: 0, totalUnits: 1, keyword: 'private' }, { type: 'other' }]) {
      expect(isIndexWorkerMessage(message)).toBe(false)
    }
  })
})
