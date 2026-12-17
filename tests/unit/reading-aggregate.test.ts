// @vitest-environment node
import { expect, it } from 'vitest'
import { aggregateReading, calendarDay, dayKey, type ReadingRow } from '../../src/main/services/reading-stats/aggregate'

const session = (month: number, day: number, seconds = 30): ReadingRow => {
  const start = new Date(2026, month - 1, day, 12).getTime()
  return { bookId: 'b', title: '山', percentage: 35, start, end: start + seconds * 1000, seconds, characters: 51 }
}

it('跨年以当地零点为界，按实际时长拆分并保持整数总量', () => {
  const midnight = new Date(2027, 0, 1).getTime()
  const row = { ...session(12, 31), start: midnight - 10000, end: midnight + 20000, characters: 100 }
  expect(aggregateReading([row], midnight + 20000)).toEqual({
    seconds: 30, characters: 100, streak: 2,
    days: [{ date: '2026-12-31', seconds: 10, characters: 33 }, { date: '2027-01-01', seconds: 20, characters: 67 }],
    books: [{ bookId: 'b', title: '山', percentage: 35, seconds: 30, characters: 100 }],
  })
})

it('同书多段合计，多个书籍按时长排序，无阅读的今天保留截至昨天的连续天数', () => {
  const rows = [session(3, 1), session(2, 28), session(2, 26), { ...session(3, 1, 120), bookId: 'a', percentage: 100 }]
  const result = aggregateReading(rows, new Date(2026, 2, 2).getTime())
  expect(result.streak).toBe(2)
  expect(result.days.at(-1)).toEqual({ date: '2026-03-01', seconds: 150, characters: 102 })
  expect(result.books).toMatchObject([{ bookId: 'a', seconds: 120, percentage: 100 }, { bookId: 'b', seconds: 90 }])
  expect(aggregateReading(rows, new Date(2026, 2, 3).getTime()).streak).toBe(0)
})

it('窗口仅含今天及之前六日，跨边界只计窗口内的时长字数，连续天数不限于七天', () => {
  const now = new Date(2026, 0, 10, 14).getTime()
  const edge = new Date(2026, 0, 4).getTime()
  const rows = Array.from({ length: 10 }, (_, i) => session(1, i + 1))
  rows.push({ ...session(1, 3), start: edge - 10000, end: edge + 20000, characters: 3 })
  rows.push({ ...session(1, 1), bookId: 'old' })
  const week = aggregateReading(rows, now, 7)
  expect(week.days).toHaveLength(7)
  expect(week.days[0]).toEqual({ date: '2026-01-04', seconds: 50, characters: 53 })
  expect(week.days.at(-1)?.date).toBe('2026-01-10')
  expect(week).toMatchObject({ seconds: 230, characters: 359, streak: 10,
    books: [{ bookId: 'b', seconds: 230, characters: 359 }] })
  expect(aggregateReading(rows, now, 30)).toMatchObject({ seconds: 360, characters: 564, streak: 10 })
  expect(aggregateReading(rows, now).days).toHaveLength(10)
})

it('恰好午夜结束不产生额外一天，零秒不计入统计', () => {
  const end = new Date(2026, 3, 1).getTime()
  const rows = [{ ...session(3, 31), start: end - 30000, end }, session(4, 1, 0)]
  expect(aggregateReading(rows, end).days).toEqual([{ date: '2026-03-31', seconds: 30, characters: 51 }])
  expect(aggregateReading([], end)).toEqual({ seconds: 0, characters: 0, streak: 0, books: [], days: [] })
})

it.each([[2, 8], [10, 1]])('本地日历月索引 %i 的换日不假设一天固定为 24 小时', (month, day) => {
  const start = new Date(2026, month, day).getTime()
  const next = new Date(2026, month, day + 1).getTime()
  expect(calendarDay(start, 1)).toBe(next)
  const seconds = (next - start) / 1000
  const row = { ...session(1, 1), start, end: next + 3600000, seconds: seconds + 3600 }
  const result = aggregateReading([row], row.end)
  expect(result.days).toMatchObject([{ date: dayKey(start), seconds }, { date: dayKey(next), seconds: 3600 }])
  expect(result.streak).toBe(2)
})
