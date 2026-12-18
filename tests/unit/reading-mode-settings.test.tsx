import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_READER_SETTINGS,
  DEFAULT_READING_MODE,
  SETTINGS_SCHEMA_VERSION,
  applyReaderSettingsUpdate,
  isReadingMode,
  parseSettingsData,
  resolveEffectiveReadingMode,
  supportsReflowReadingMode,
  type Book,
} from '../../src/shared/models'
import { DEFAULT_READER_TYPOGRAPHY } from '../../src/shared/reader-typography'
import type { CongReadApi } from '../../src/shared/ipc-contract'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { SettingsRepository } from '../../src/main/services/settings-repository'
import { TypographyPanel } from '../../src/renderer/features/typography/TypographyPanel'
import { resolveTypographyDraft } from '../../src/renderer/features/typography/typography-draft'
import { useAppStore } from '../../src/renderer/stores/app-store'

function sampleBook(format?: 'txt' | 'epub' | 'pdf'): Book {
  return {
    id: '77777777-7777-4777-8777-777777777777',
    ...(format ? { format } : {}),
    title: '阅读模式测试书',
    originalFileName: `sample.${format ?? 'txt'}`,
    originalPath: `C:/books/sample.${format ?? 'txt'}`,
    sourceEncoding: 'utf-8',
    contentHash: 'a'.repeat(64),
    contentLength: 100,
    importedAt: '2026-01-01T00:00:00.000Z',
    lastReadAt: null,
    progress: { anchorOffset: 0, percentage: 0, updatedAt: null },
  }
}

afterEach(() => {
  cleanup()
  useAppStore.setState({
    ...DEFAULT_READER_SETTINGS,
    savingReadingMode: false,
    error: null,
  })
})

describe('F20-01 阅读模式设置与格式能力边界', () => {
  it('区分 scroll/paged 与 PDF 固定页面能力', () => {
    expect(DEFAULT_READING_MODE).toBe('scroll')
    expect(DEFAULT_READER_SETTINGS.readingMode).toBe('scroll')
    expect(isReadingMode('scroll')).toBe(true)
    expect(isReadingMode('paged')).toBe(true)
    expect(isReadingMode('fixed')).toBe(false)
    expect(isReadingMode(null)).toBe(false)

    expect(supportsReflowReadingMode(undefined)).toBe(true)
    expect(supportsReflowReadingMode('txt')).toBe(true)
    expect(supportsReflowReadingMode('epub')).toBe(true)
    expect(supportsReflowReadingMode('pdf')).toBe(false)

    expect(resolveEffectiveReadingMode('txt', 'paged')).toBe('paged')
    expect(resolveEffectiveReadingMode('epub', 'paged')).toBe('paged')
    expect(resolveEffectiveReadingMode('epub', 'scroll')).toBe('scroll')
    expect(resolveEffectiveReadingMode('pdf', 'paged')).toBe('fixed')
    expect(resolveEffectiveReadingMode('pdf', 'scroll')).toBe('fixed')
  })

  it('兼容旧版缺失 readingMode 的 settings.json，拒绝非法 readingMode', () => {
    const legacy = parseSettingsData({
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      reader: { fontSize: 22, themeMode: 'sepia' },
    })
    expect(legacy?.reader).toEqual({ ...DEFAULT_READER_SETTINGS, fontSize: 22, themeMode: 'sepia', readingMode: 'scroll' })

    const paged = parseSettingsData({
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      reader: { ...DEFAULT_READER_SETTINGS, readingMode: 'paged' },
    })
    expect(paged?.reader.readingMode).toBe('paged')

    expect(parseSettingsData({
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      reader: { ...DEFAULT_READER_SETTINGS, readingMode: 'fixed' },
    })).toBeNull()

    expect(applyReaderSettingsUpdate(DEFAULT_READER_SETTINGS, { readingMode: 'paged' }).readingMode).toBe('paged')
    expect(applyReaderSettingsUpdate(
      { ...DEFAULT_READER_SETTINGS, readingMode: 'paged' },
      { fontSize: 24 },
    )).toEqual({ ...DEFAULT_READER_SETTINGS, fontSize: 24, readingMode: 'paged' })
  })

  it('SQLite 与 JSON 后端均完整持久化 readingMode 并在重开后恢复', async () => {
    const root = await files.mkdtemp(path.join(tmpdir(), 'congread-reading-mode-'))
    try {
      const dbPath = path.join(root, 'congread.sqlite')
      let conn = new DatabaseConnection(dbPath).open()
      try {
        const ctx = createSqliteRepositoryContext(conn)
        expect(await ctx.settings.get()).toEqual(DEFAULT_READER_SETTINGS)
        const saved = await ctx.settings.update({ readingMode: 'paged' })
        expect(saved.readingMode).toBe('paged')
      } finally {
        conn.close()
      }

      conn = new DatabaseConnection(dbPath).open()
      try {
        const reopened = createSqliteRepositoryContext(conn)
        expect((await reopened.settings.get()).readingMode).toBe('paged')
        expect((await reopened.settings.update({ readingMode: 'scroll' })).readingMode).toBe('scroll')
      } finally {
        conn.close()
      }

      const jsonDir = path.join(root, 'json-profile')
      await files.mkdir(jsonDir, { recursive: true })
      const jsonRepo = new SettingsRepository(jsonDir)
      expect((await jsonRepo.get()).readingMode).toBe('scroll')
      expect((await jsonRepo.update({ readingMode: 'paged' })).readingMode).toBe('paged')
      expect((await new SettingsRepository(jsonDir).get()).readingMode).toBe('paged')
    } finally {
      await files.rm(root, { recursive: true, force: true })
    }
  })

  it('TypographyPanel 对 TXT/EPUB 提供滚动与分页切换，对 PDF 显示固定页面且不参与重排', async () => {
    const onChangeReadingMode = vi.fn().mockResolvedValue(null)
    const resolved = resolveTypographyDraft(DEFAULT_READER_TYPOGRAPHY, {})

    const { rerender } = render(
      <TypographyPanel
        book={sampleBook('epub')}
        saved={DEFAULT_READER_TYPOGRAPHY}
        draft={{}}
        resolved={resolved}
        readingMode="scroll"
        onChangeReadingMode={onChangeReadingMode}
        onSwitchEncoding={vi.fn()}
        onChange={vi.fn()}
        onPreview={vi.fn()}
        onSave={vi.fn().mockResolvedValue(null)}
        onClose={vi.fn()}
      />,
    )

    const scrollRadio = screen.getByRole('radio', { name: '纵向滚动' })
    const pagedRadio = screen.getByRole('radio', { name: '左右分页' })
    expect(scrollRadio.getAttribute('aria-checked')).toBe('true')
    expect(pagedRadio.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(pagedRadio)
    await waitFor(() => expect(onChangeReadingMode).toHaveBeenCalledWith('paged'))

    rerender(
      <TypographyPanel
        book={sampleBook('pdf')}
        saved={DEFAULT_READER_TYPOGRAPHY}
        draft={{}}
        resolved={resolved}
        readingMode="paged"
        onChangeReadingMode={onChangeReadingMode}
        onSwitchEncoding={vi.fn()}
        onChange={vi.fn()}
        onPreview={vi.fn()}
        onSave={vi.fn().mockResolvedValue(null)}
        onClose={vi.fn()}
      />,
    )

    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('固定页面')
  })

  it('app-store setReadingMode 成功保存并在失败时回滚到先前模式', async () => {
    const updateSettings = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { ...DEFAULT_READER_SETTINGS, readingMode: 'paged' } })
      .mockResolvedValueOnce({ ok: false, error: { code: 'STORAGE_FAILED', message: '写入失败' } })
    window.congRead = { updateSettings } as unknown as CongReadApi

    expect(await useAppStore.getState().setReadingMode('paged')).toBeNull()
    expect(useAppStore.getState().readingMode).toBe('paged')

    expect(await useAppStore.getState().setReadingMode('scroll')).toBe('写入失败')
    expect(useAppStore.getState().readingMode).toBe('paged')
  })
})
