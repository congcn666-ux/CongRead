// @vitest-environment node
import { EventEmitter } from 'node:events'
import path from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestDatabase } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { readingActivityHandler } from '../../src/main/ipc/reading-activity'
import { trustIpcWebContents } from '../../src/main/ipc/trusted-sender'
import type { ReadingActivitySignal } from '../../src/shared/ipc'

const window = Object.assign(new EventEmitter(), {
  isVisible: () => true,
  isFocused: () => true,
  isDestroyed: (): boolean => false,
})
const power = new EventEmitter()
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => window },
  get powerMonitor() { return power },
}))

const bookId = '11111111-1111-4111-8111-111111111111'
const base = '2026-01-01T00:00:00.000Z'
const cleanups: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(base)) })
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close()
  vi.useRealTimers()
  expect(window.listenerCount('blur')).toBe(0)
  expect(power.listenerCount('suspend')).toBe(0)
  expect(power.listenerCount('lock-screen')).toBe(0)
  expect(power.listenerCount('unlock-screen')).toBe(0)
})

async function setup() {
  const fixture = createTestDatabase()
  cleanups.push(fixture.dispose)
  const { connection } = fixture
  const repositories = createSqliteRepositoryContext(connection)
  await repositories.library.add({
    id: bookId, title: '游记', contentHash: 'a'.repeat(64), contentLength: 1000,
    originalFileName: '游记.txt', originalPath: path.join(fixture.directory, '游记.txt'),
    sourceEncoding: 'utf-8', importedAt: base, lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
  })
  const frame = { url: 'http://localhost:15231/reader' }
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false })
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent
  const revoke = trustIpcWebContents(event.sender, {
    mainBundleDirectory: path.resolve('.vite/build'), rendererName: 'main_window', devServerUrl: frame.url,
  })
  const handler = readingActivityHandler(repositories)
  cleanups.push(revoke, handler.dispose)
  const send = (signal: ReadingActivitySignal, offset = 0) => handler.activity(event, { signal, bookId, offset })
  const rows = () => connection.database.prepare('SELECT * FROM reading_sessions ORDER BY started_at').all()
  return { send, rows, connection, sender, revoke, repositories, summary: (request: unknown) => handler.summary(event, request),
    clear: (request: unknown) => handler.clear(event, request) }
}

it('清除需要确认，删除失败回滚，重试只清统计且不影响其它书库记录', async () => {
  const { clear, rows, send, connection, repositories, revoke } = await setup()
  const db = connection.database
  await repositories.library.updateProgress(bookId, 750)
  repositories.tags.setForBook(bookId, [repositories.tags.create('旅行').id])
  const locator = (offset: number) => JSON.stringify({ format: 'txt', schemaVersion: 1, offset })
  for (const kind of ['note', 'bookmark']) {
    db.prepare(`INSERT INTO annotations(id, book_id, kind, locator_schema_version, locator_format, start_locator_json,
      end_locator_json, quote, note, created_at, updated_at) VALUES(?,?,?,1,'txt',?,?,?,?,?,?)`)
      .run(kind, bookId, kind, locator(0), kind === 'note' ? locator(2) : null, '山林', kind === 'note' ? '随记' : null, base, base)
  }
  const snapshot = () => ['books', 'reading_progress', 'annotations', 'book_tags', 'tags'].map(table =>
    connection.database.prepare('SELECT * FROM ' + table).all())
  const before = snapshot()
  const confirmed = { confirmed: true }
  send('start')
  send('interact')
  vi.advanceTimersByTime(15000)
  expect(clear(confirmed)).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
  send('end', 10)
  expect(clear({ confirmed: false })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
  db.exec("CREATE TRIGGER fail AFTER DELETE ON reading_sessions BEGIN SELECT RAISE(ABORT,'test'); END")
  expect(clear(confirmed)).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
  expect(rows()).toHaveLength(1)
  db.exec('DROP TRIGGER fail')
  expect(clear(confirmed)).toEqual({ ok: true, value: true })
  expect(clear(confirmed)).toEqual({ ok: true, value: true })
  connection.close()
  connection.open()
  expect(rows()).toEqual([])
  expect(snapshot()).toEqual(before)
  revoke()
  expect(clear(confirmed)).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
})

it('范围查询只返回本地摘要，空库按选定日期填零，拒绝越权和非法范围', async () => {
  const { summary, revoke, connection } = await setup()
  vi.setSystemTime(new Date(2026, 2, 1, 13))
  expect(summary({ range: 'all' })).toEqual({ ok: true, value: { days: [], books: [], seconds: 0, characters: 0, streak: 0 } })
  const month = summary({ range: 30 })
  if (!month.ok) throw new Error(month.error.message)
  expect(month.value.days).toHaveLength(30)
  expect(month.value.days[0]).toEqual({ date: '2026-01-31', seconds: 0, characters: 0 })
  expect(month.value.days.at(-1)).toEqual({ date: '2026-03-01', seconds: 0, characters: 0 })
  expect(summary({ range: 8 })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
  connection.close()
  expect(summary({ range: 7 })).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
  connection.open()
  expect(summary({ range: 7 })).toMatchObject({ ok: true })
  revoke()
  expect(summary({ range: 7 })).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
})

it('滚动只更新内存，同段折返不重复累计，失焦后即时结算', async () => {
  const { send, rows, repositories } = await setup()
  send('start', 20)
  send('interact', 20)
  for (let i = 1; i <= 100; i++) {
    vi.advanceTimersByTime(100)
    send('position', i + 20)
  }
  expect(rows()).toEqual([])
  send('position', 60)
  vi.advanceTimersByTime(5000)
  expect(rows()).toMatchObject([{ book_id: bookId, started_at: base, last_activity_at: base, active_seconds: 15, estimated_characters: 100 }])
  vi.advanceTimersByTime(3200)
  send('position', 150)
  window.emit('blur')
  expect(rows()).toMatchObject([{ active_seconds: 18, estimated_characters: 130, ended_at: '2026-01-01T00:00:18.200Z' }])
  send('interact', 500)
  vi.advanceTimersByTime(30000)
  window.emit('focus')
  vi.advanceTimersByTime(30000)
  send('interact', 600)
  vi.advanceTimersByTime(2000)
  send('end', 640)
  expect(rows()).toMatchObject([{ active_seconds: 18 }, { active_seconds: 2, estimated_characters: 40 }])
  expect((await repositories.library.get(bookId)).progress.anchorOffset).toBe(0)
})

it('休眠和渲染进程退出结束区间，重启数据库只读取已保存的有效时间', async () => {
  const { send, sender, connection, rows } = await setup()
  send('start')
  send('interact')
  vi.advanceTimersByTime(4000)
  power.emit('suspend')
  vi.advanceTimersByTime(3600000)
  power.emit('resume')
  send('interact', 50)
  vi.advanceTimersByTime(17000)
  sender.emit('render-process-gone')
  connection.close()
  connection.open()
  expect(rows()).toMatchObject([{ active_seconds: 4 }, { active_seconds: 17 }])
  expect(vi.getTimerCount()).toBe(0)
})

it('跨午夜后空闲、隐藏、失焦和休眠交错，重启仅汇总真实活跃区间', async () => {
  const { send, connection, rows, summary } = await setup()
  const midnight = new Date(2026, 0, 1).getTime()
  vi.setSystemTime(midnight - 30000)
  send('start')
  send('interact', 10)
  vi.advanceTimersByTime(20000)
  send('position', 100)
  vi.advanceTimersByTime(80000)
  expect(vi.getTimerCount()).toBe(0)
  send('position', 500)
  vi.advanceTimersByTime(30000)
  send('interact', 500)
  vi.advanceTimersByTime(7000)
  send('hide', 514)
  window.emit('blur')
  power.emit('suspend')
  vi.advanceTimersByTime(3600000)
  power.emit('resume')
  send('show', 514)
  send('interact', 550)
  vi.advanceTimersByTime(60000)
  window.emit('focus')
  vi.advanceTimersByTime(30000)
  send('interact', 600)
  vi.advanceTimersByTime(5000)
  send('end', 620)
  connection.close()
  connection.open()
  expect(rows().map(row => row.active_seconds)).toEqual([90, 7, 5])
  expect(summary({ range: 'all' })).toMatchObject({ ok: true, value: {
    seconds: 102, characters: 124, streak: 2,
    days: [{ date: '2025-12-31', seconds: 30, characters: 30 }, { date: '2026-01-01', seconds: 72, characters: 94 }],
  } })
  vi.setSystemTime(new Date(2026, 0, 3, 12))
  expect(summary({ range: 7 })).toMatchObject({ ok: true, value: { streak: 0, seconds: 102 } })
})

it('主进程异常退出只保留已写入的心跳，写入错误恢复后继续使用同一行', async () => {
  const { send, connection, rows } = await setup()
  send('start')
  send('interact')
  connection.database.exec("CREATE TRIGGER fail BEFORE INSERT ON reading_sessions BEGIN SELECT RAISE(ABORT,'test'); END")
  vi.advanceTimersByTime(15000)
  expect(rows()).toEqual([])
  connection.database.exec('DROP TRIGGER fail')
  vi.advanceTimersByTime(29999)
  vi.clearAllTimers()
  connection.close()
  connection.open()
  expect(rows()).toMatchObject([{ active_seconds: 30, ended_at: '2026-01-01T00:00:30.000Z' }])
})

it('本地日历聚合跨午夜的心跳并读取当前进度，手动已读不覆盖实际百分比', async () => {
  const { repositories, connection } = await setup()
  const midnight = new Date(2026, 1, 1).getTime()
  const point = { id: 'test', bookId, start: midnight - 5000, lastActivity: midnight - 5000, end: midnight + 5000, characters: 71 }
  expect(repositories.readingSessions.save(point)).toBe(true)
  expect(repositories.readingSessions.save(point)).toBe(true)
  await repositories.library.updateProgress(bookId, 750)
  repositories.books.setStatus(bookId, 'finished')
  connection.close()
  connection.open()
  expect(repositories.readingSessions.summary(point.end)).toEqual({
    seconds: 10, characters: 71, streak: 2,
    days: [{ date: '2026-01-31', seconds: 5, characters: 35 }, { date: '2026-02-01', seconds: 5, characters: 36 }],
    books: [{ bookId, title: '游记', percentage: 75, seconds: 10, characters: 71 }],
  })
})

it('目录跳转前结算，跳过的正文不算字数', async () => {
  const { send, rows } = await setup()
  send('start')
  send('interact', 50)
  vi.advanceTimersByTime(4000)
  send('hide', 70)
  send('show', 800)
  vi.advanceTimersByTime(5000)
  send('interact', 800)
  vi.advanceTimersByTime(1500)
  send('end', 852)
  expect(rows()).toMatchObject([{ active_seconds: 4, estimated_characters: 20 }, { active_seconds: 1, estimated_characters: 52 }])
})

it('拒绝超出书长或来自未授权页面的活动，位置变化无法独立启动会话', async () => {
  const { send, rows, revoke } = await setup()
  expect(send('start', 1001)).toEqual({ ok: true, value: false })
  send('start')
  expect(send('interact', 1001)).toEqual({ ok: true, value: false })
  send('position', 100)
  revoke()
  expect(send('interact')).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
  vi.advanceTimersByTime(20000)
  expect(rows()).toEqual([])
})

it('Q08-03 窗口已销毁时触发 destroyed 或 dispose 不抛错，且仍彻底释放全局 powerMonitor 监听', async () => {
  const { send, sender } = await setup()
  send('start')
  expect(power.listenerCount('suspend')).toBe(1)
  expect(power.listenerCount('resume')).toBe(1)

  const originalOff = window.off.bind(window)
  const originalIsDestroyed = window.isDestroyed
  window.isDestroyed = () => true
  window.off = (() => { throw new TypeError('Object has been destroyed') }) as typeof window.off
  try {
    expect(() => sender.emit('destroyed')).not.toThrow()
    expect(power.listenerCount('suspend')).toBe(0)
    expect(power.listenerCount('resume')).toBe(0)
    expect(power.listenerCount('lock-screen')).toBe(0)
    expect(power.listenerCount('unlock-screen')).toBe(0)
  } finally {
    window.off = originalOff
    window.isDestroyed = originalIsDestroyed
    window.removeAllListeners('focus')
    window.removeAllListeners('blur')
  }
})

it('Q08-04 锁屏与休眠交错时暂停计时且不提前恢复，3 小时不计入时长，解锁唤醒后首次交互恢复计时', async () => {
  const { send, rows } = await setup()
  send('start')
  send('interact', 10)
  vi.advanceTimersByTime(5000)

  // 锁屏立即结算 5s，锁屏期间的 3 小时不计入阅读时长
  power.emit('lock-screen')
  expect(power.listenerCount('lock-screen')).toBe(1)
  expect(rows()).toMatchObject([{ active_seconds: 5 }])
  vi.advanceTimersByTime(3 * 3600 * 1000)

  // 锁屏叠加休眠后，若仅解锁尚未 resume 不可提前恢复计时
  power.emit('suspend')
  power.emit('unlock-screen')
  send('interact', 20)
  vi.advanceTimersByTime(10000)
  expect(rows()).toHaveLength(1)

  // resume 后首次交互恢复计时
  power.emit('resume')
  send('interact', 20)
  vi.advanceTimersByTime(6000)
  send('end', 45)
  expect(rows()).toMatchObject([
    { active_seconds: 5 },
    { active_seconds: 6, estimated_characters: 25 },
  ])
})
