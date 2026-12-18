// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  BACKUP_ARCHIVE_MAGIC,
  BACKUP_CHECKSUMS_PATH,
  BACKUP_DATABASE_PATH,
  BACKUP_FILE_EXTENSION,
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_PATH,
  BackupContractError,
  categoryForBackupPath,
  isBackupSha256,
  isSafeBackupEntryPath,
  parseBackupChecksums,
  parseBackupManifest,
  validateBackupManifestChecksums,
} from '../../src/shared/backup'

const bookId = '11111111-1111-4111-8111-111111111111'
const hash = 'a'.repeat(64)

function validManifest() {
  return {
    format: BACKUP_ARCHIVE_MAGIC,
    formatVersion: BACKUP_FORMAT_VERSION,
    encrypted: false as const,
    appVersion: '0.3.0',
    schemaVersion: 4,
    createdAt: '2026-12-18T00:00:00.000Z',
    counts: {
      books: 2,
      deletedBooks: 1,
      annotations: 3,
      tags: 2,
      readingSessions: 5,
      coverAssets: 1,
      entries: 3,
      totalBytes: 4096 + 1200 + 800,
    },
    entries: [
      { path: BACKUP_DATABASE_PATH, category: 'database' as const, byteLength: 4096 },
      { path: `books/${bookId}/content.txt`, category: 'book' as const, byteLength: 1200 },
      { path: `covers/${bookId}/cover.png`, category: 'cover' as const, byteLength: 800 },
    ],
  }
}

function validChecksums() {
  return {
    formatVersion: BACKUP_FORMAT_VERSION,
    algorithm: 'sha256' as const,
    files: {
      [BACKUP_MANIFEST_PATH]: hash,
      [BACKUP_DATABASE_PATH]: 'b'.repeat(64),
      [`books/${bookId}/content.txt`]: 'c'.repeat(64),
      [`covers/${bookId}/cover.png`]: 'd'.repeat(64),
    },
  }
}

describe('F18-01 .congread-backup 契约与清单校验', () => {
  it('解析并深冻结有效 manifest 与 checksums，并核验一一对应', () => {
    expect(BACKUP_FILE_EXTENSION).toBe('.congread-backup')
    const rawManifest = validManifest()
    const manifest = parseBackupManifest(rawManifest)
    rawManifest.entries.push({ path: 'books/x/y', category: 'book', byteLength: 1 })
    expect(manifest.entries).toHaveLength(3)
    expect(Object.isFrozen(manifest)).toBe(true)
    expect(Object.isFrozen(manifest.counts)).toBe(true)
    expect(Object.isFrozen(manifest.entries)).toBe(true)
    expect(Object.isFrozen(manifest.entries[0])).toBe(true)

    const checksums = parseBackupChecksums(validChecksums())
    expect(Object.isFrozen(checksums)).toBe(true)
    expect(Object.isFrozen(checksums.files)).toBe(true)
    expect(validateBackupManifestChecksums(manifest, checksums)).toEqual({ ok: true })
    expect(isBackupSha256(hash)).toBe(true)
    expect(isBackupSha256('A'.repeat(64))).toBe(false)
  })

  it('严格过滤归档路径，阻止 Zip Slip、反斜杠、绝对路径、盘符、隐藏文件与未知顶层目录', () => {
    for (const valid of [
      BACKUP_MANIFEST_PATH,
      BACKUP_DATABASE_PATH,
      BACKUP_CHECKSUMS_PATH,
      `books/${bookId}/content.txt`,
      `books/${bookId}/source.bin`,
      `covers/${bookId}.png`,
      `covers/${bookId}/thumb.png`,
    ]) {
      expect(isSafeBackupEntryPath(valid), valid).toBe(true)
    }
    expect(categoryForBackupPath(BACKUP_DATABASE_PATH)).toBe('database')
    expect(categoryForBackupPath(`books/${bookId}/content.txt`)).toBe('book')
    expect(categoryForBackupPath(`covers/${bookId}/thumb.png`)).toBe('cover')
    expect(categoryForBackupPath(BACKUP_MANIFEST_PATH)).toBeNull()

    for (const invalid of [
      '',
      '../evil.txt',
      `books/${bookId}/../../escape.txt`,
      `books/${bookId}\\content.txt`,
      '/etc/passwd',
      'C:/Windows/win.ini',
      'books/not-a-uuid/content.txt',
      `books/${bookId}/.hidden`,
      `books/${bookId}/content.txt\0.png`,
      'search-cache/index.sqlite',
      'settings.json',
      `covers/${bookId}/a/b/c/d.png`,
      'covers/CON.png', 'covers/nul', 'covers/COM1.jpg', 'covers/logo.png.',
      `books/${bookId}/content.txt/`,
      `books//${bookId}/content.txt`,
    ]) {
      expect(isSafeBackupEntryPath(invalid), invalid).toBe(false)
    }
  })

  it('拒绝不兼容版本、加密标记、缺失数据库、重复路径、统计不一致与未知字段', () => {
    expect(() => parseBackupManifest({ ...validManifest(), formatVersion: 2 }))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_VERSION' }))
    expect(() => parseBackupManifest({ ...validManifest(), encrypted: true }))
      .toThrow(expect.objectContaining({ code: 'ENCRYPTED_UNSUPPORTED' }))

    for (const bad of [
      null,
      [],
      { ...validManifest(), format: 'other' },
      { ...validManifest(), extra: true },
      { ...validManifest(), appVersion: 'not-semver' },
      { ...validManifest(), schemaVersion: 0 },
      { ...validManifest(), createdAt: '2026-12-18' },
      { ...validManifest(), counts: { ...validManifest().counts, deletedBooks: 3 } },
      { ...validManifest(), counts: { ...validManifest().counts, entries: 2 } },
      { ...validManifest(), counts: { ...validManifest().counts, totalBytes: 10 } },
      { ...validManifest(), entries: [{ path: `books/${bookId}/content.txt`, category: 'book', byteLength: 1200 }] },
      {
        ...validManifest(),
        counts: { ...validManifest().counts, entries: 2, totalBytes: 8192 },
        entries: [
          { path: BACKUP_DATABASE_PATH, category: 'database', byteLength: 4096 },
          { path: BACKUP_DATABASE_PATH, category: 'database', byteLength: 4096 },
        ],
      },
      {
        ...validManifest(),
        counts: { ...validManifest().counts, entries: 2, totalBytes: 4096 + 1200 },
        entries: [
          { path: BACKUP_DATABASE_PATH, category: 'database', byteLength: 4096 },
          { path: `books/${bookId}/content.txt`, category: 'cover', byteLength: 1200 },
        ],
      },
    ]) {
      expect(() => parseBackupManifest(bad)).toThrow(BackupContractError)
    }
  })

  it('拒绝非法 checksums、自身嵌套摘要、原型污染键及与 manifest 集合不一致', () => {
    expect(() => parseBackupChecksums({ ...validChecksums(), formatVersion: 99 }))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_VERSION' }))
    expect(() => parseBackupChecksums({ ...validChecksums(), algorithm: 'md5' })).toThrow(BackupContractError)
    expect(() => parseBackupChecksums({
      ...validChecksums(),
      files: { ...validChecksums().files, [BACKUP_CHECKSUMS_PATH]: hash },
    })).toThrow(BackupContractError)
    expect(() => parseBackupChecksums({
      ...validChecksums(),
      files: { ...validChecksums().files, '../escape': hash },
    })).toThrow(BackupContractError)
    expect(() => parseBackupChecksums({
      ...validChecksums(),
      files: JSON.parse(`{"__proto__":"${hash}","manifest.json":"${hash}"}`),
    })).toThrow(BackupContractError)

    const manifest = parseBackupManifest(validManifest())
    const missingOne = parseBackupChecksums({
      ...validChecksums(),
      files: { [BACKUP_MANIFEST_PATH]: hash, [BACKUP_DATABASE_PATH]: hash },
    })
    expect(validateBackupManifestChecksums(manifest, missingOne).ok).toBe(false)

    const extraOne = parseBackupChecksums({
      ...validChecksums(),
      files: { ...validChecksums().files, [`covers/${bookId}/extra.png`]: hash },
    })
    expect(validateBackupManifestChecksums(manifest, extraOne).ok).toBe(false)
  })
})
