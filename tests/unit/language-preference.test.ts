// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_LANGUAGE_MODE,
  DEFAULT_READER_SETTINGS,
  applyReaderSettingsUpdate,
  isLanguageMode,
  parseSettingsData,
  resolveLocale,
} from '../../src/shared/models'
import { DatabaseConnection } from '../../src/main/db/connection'
import { migrateDatabase } from '../../src/main/db/migrations'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'
import { SqliteReaderSettingsRepository } from '../../src/main/db/repositories'

describe('语言偏好模型、系统语言解析与 SQLite v8 持久化', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('根据显式设置和系统语言准确解析生效语言', () => {
    expect(isLanguageMode('system')).toBe(true)
    expect(isLanguageMode('zh-CN')).toBe(true)
    expect(isLanguageMode('en')).toBe(true)
    expect(isLanguageMode('fr')).toBe(false)

    expect(resolveLocale('zh-CN', 'en-US')).toBe('zh-CN')
    expect(resolveLocale('en', 'zh-CN')).toBe('en')

    expect(resolveLocale('system', 'zh')).toBe('zh-CN')
    expect(resolveLocale('system', 'zh-CN')).toBe('zh-CN')
    expect(resolveLocale('system', 'zh-Hans-CN')).toBe('zh-CN')
    expect(resolveLocale('system', 'zh-TW')).toBe('zh-CN')
    expect(resolveLocale('system', 'zh_HK')).toBe('zh-CN')

    expect(resolveLocale('system', 'en')).toBe('en')
    expect(resolveLocale('system', 'en-US')).toBe('en')
    expect(resolveLocale('system', 'en-GB')).toBe('en')
    expect(resolveLocale('system', 'ja-JP')).toBe('en')
    expect(resolveLocale('system', '')).toBe('en')
    expect(resolveLocale('system', undefined)).toBe('en')
  })

  it('兼容旧版缺少 language 的 JSON 设置并拒绝非法值', () => {
    const legacy = parseSettingsData({
      schemaVersion: 1,
      reader: { fontSize: 20, themeMode: 'dark' },
    })
    expect(legacy?.reader.language).toBe(DEFAULT_LANGUAGE_MODE)
    expect(legacy?.reader.themeMode).toBe('dark')

    const explicit = parseSettingsData({
      schemaVersion: 1,
      reader: { fontSize: 20, language: 'en' },
    })
    expect(explicit?.reader.language).toBe('en')

    expect(parseSettingsData({
      schemaVersion: 1,
      reader: { fontSize: 20, language: 'ja' },
    })).toBeNull()

    const updated = applyReaderSettingsUpdate(DEFAULT_READER_SETTINGS, { language: 'en' })
    expect(updated).toEqual({ ...DEFAULT_READER_SETTINGS, language: 'en' })
  })

  it('从 v7 升级到 v8 时为 reader_settings 自动补齐 language 默认值并支持读写持久化', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'congread-i18n-db-'))
    dirs.push(dir)
    const dbPath = path.join(dir, 'library.sqlite')

    const v7 = new DatabaseConnection(dbPath).open()
    migrateDatabase(v7, DATABASE_MIGRATIONS.slice(0, 7))
    v7.database.prepare(`INSERT INTO reader_settings (
      id, schema_version, theme, font_family, font_size, line_height, paragraph_spacing,
      content_width, text_align, reading_mode, updated_at
    ) VALUES (1, 1, 'dark', NULL, 22, 1.8, 1, 760, 'left', 'paged', '2026-12-25T00:00:00.000Z')`).run()
    v7.close()

    const v8 = new DatabaseConnection(dbPath).open()
    migrateDatabase(v8, DATABASE_MIGRATIONS)
    const repo = new SqliteReaderSettingsRepository(v8, () => '2026-12-25T01:00:00.000Z')
    const initial = await repo.get()
    expect(initial).toEqual({
      ...DEFAULT_READER_SETTINGS,
      themeMode: 'dark',
      fontSize: 22,
      readingMode: 'paged',
      language: 'system',
    })

    const saved = await repo.update({ language: 'en' })
    expect(saved.language).toBe('en')
    expect(saved.themeMode).toBe('dark')
    v8.close()

    const reopened = new DatabaseConnection(dbPath).open()
    const reopenedRepo = new SqliteReaderSettingsRepository(reopened)
    expect((await reopenedRepo.get()).language).toBe('en')
    reopened.close()
  })
})
