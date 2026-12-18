import {
  BACKUP_ARCHIVE_MAGIC,
  BACKUP_CHECKSUMS_PATH,
  BACKUP_DATABASE_PATH,
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_PATH,
  BACKUP_MAX_ENTRY_BYTES,
  BACKUP_MAX_ENTRY_COUNT,
  BACKUP_MAX_PATH_LENGTH,
  BACKUP_MAX_UNCOMPRESSED_BYTES,
  type BackupChecksums,
  type BackupEntryCategory,
  type BackupManifest,
  type BackupManifestCounts,
  type BackupManifestEntry,
} from './contracts'

const SHA256_HEX = /^[0-9a-f]{64}$/
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const APP_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]{1,32})?$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export class BackupContractError extends Error {
  constructor(
    readonly code: 'INVALID_MANIFEST' | 'INVALID_CHECKSUMS' | 'UNSUPPORTED_VERSION' | 'ENCRYPTED_UNSUPPORTED',
    message: string,
  ) {
    super(message)
    this.name = 'BackupContractError'
  }
}

type RecordValue = Record<string, unknown>

function isPlainRecord(value: unknown): value is RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasExactKeys(value: RecordValue, required: readonly string[]): boolean {
  const keys = Object.keys(value)
  return keys.length === required.length && required.every(key => Object.hasOwn(value, key))
}

function isNonNegativeInt(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
}

function isIsoUtcTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 20 && value.length <= 32 &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

export function isBackupSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value)
}

/** Strict whitelist validation preventing Zip Slip, absolute paths, drive letters, backslashes and hidden dotfiles. */
export function isSafeBackupEntryPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > BACKUP_MAX_PATH_LENGTH) return false
  if (value.includes('\0') || value.includes('\\') || value.includes(':') || /[\u0000-\u001f\u007f]/.test(value)) return false
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//')) return false
  if (value === BACKUP_MANIFEST_PATH || value === BACKUP_DATABASE_PATH || value === BACKUP_CHECKSUMS_PATH) return true
  const segments = value.split('/')
  if (segments.some(segment => !SAFE_SEGMENT.test(segment) || segment.endsWith('.') ||
    /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment))) {
    return false
  }
  if (segments[0] === 'books') {
    return segments.length >= 3 && segments.length <= 4 && UUID_V4.test(segments[1]!)
  }
  if (segments[0] === 'covers') {
    return segments.length >= 2 && segments.length <= 4
  }
  return false
}

export function categoryForBackupPath(entryPath: string): BackupEntryCategory | null {
  if (!isSafeBackupEntryPath(entryPath)) return null
  if (entryPath === BACKUP_DATABASE_PATH) return 'database'
  if (entryPath.startsWith('books/')) return 'book'
  if (entryPath.startsWith('covers/')) return 'cover'
  return null
}

export function parseBackupManifest(value: unknown): BackupManifest {
  if (!isPlainRecord(value)) {
    throw new BackupContractError('INVALID_MANIFEST', '备份清单格式无效。')
  }
  if (Object.hasOwn(value, 'format') && value.format !== BACKUP_ARCHIVE_MAGIC) {
    throw new BackupContractError('INVALID_MANIFEST', '不是有效的 CongRead 备份文件。')
  }
  if (Object.hasOwn(value, 'formatVersion') && value.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupContractError('UNSUPPORTED_VERSION', '当前版本不支持此备份格式版本。')
  }
  if (Object.hasOwn(value, 'encrypted') && value.encrypted !== false) {
    throw new BackupContractError('ENCRYPTED_UNSUPPORTED', '当前版本不支持加密备份。')
  }
  if (!hasExactKeys(value, ['format', 'formatVersion', 'encrypted', 'appVersion', 'schemaVersion', 'createdAt', 'counts', 'entries'])) {
    throw new BackupContractError('INVALID_MANIFEST', '备份清单字段不完整或包含未知字段。')
  }
  if (typeof value.appVersion !== 'string' || value.appVersion.length > 64 || !APP_VERSION.test(value.appVersion)) {
    throw new BackupContractError('INVALID_MANIFEST', '备份应用版本无效。')
  }
  if (!isNonNegativeInt(value.schemaVersion, 10_000) || value.schemaVersion < 1) {
    throw new BackupContractError('INVALID_MANIFEST', '备份数据库版本号无效。')
  }
  if (!isIsoUtcTimestamp(value.createdAt)) {
    throw new BackupContractError('INVALID_MANIFEST', '备份创建时间格式无效。')
  }
  if (!isPlainRecord(value.counts) || !hasExactKeys(value.counts, [
    'books', 'deletedBooks', 'annotations', 'tags', 'readingSessions', 'coverAssets', 'entries', 'totalBytes',
  ])) {
    throw new BackupContractError('INVALID_MANIFEST', '备份统计字段无效。')
  }
  const rawCounts = value.counts
  if (!isNonNegativeInt(rawCounts.books) || !isNonNegativeInt(rawCounts.deletedBooks) ||
    !isNonNegativeInt(rawCounts.annotations) || !isNonNegativeInt(rawCounts.tags) ||
    !isNonNegativeInt(rawCounts.readingSessions) || !isNonNegativeInt(rawCounts.coverAssets) ||
    !isNonNegativeInt(rawCounts.entries, BACKUP_MAX_ENTRY_COUNT) ||
    !isNonNegativeInt(rawCounts.totalBytes, BACKUP_MAX_UNCOMPRESSED_BYTES) ||
    rawCounts.deletedBooks > rawCounts.books) {
    throw new BackupContractError('INVALID_MANIFEST', '备份统计数值超出合法范围。')
  }
  if (!Array.isArray(value.entries) || value.entries.length === 0 || value.entries.length > BACKUP_MAX_ENTRY_COUNT) {
    throw new BackupContractError('INVALID_MANIFEST', '备份条目列表无效或超出数量上限。')
  }

  const seenPaths = new Set<string>()
  const entries: BackupManifestEntry[] = []
  let hasDatabase = false
  let totalBytes = 0

  for (const raw of value.entries) {
    if (!isPlainRecord(raw) || !hasExactKeys(raw, ['path', 'category', 'byteLength'])) {
      throw new BackupContractError('INVALID_MANIFEST', '备份条目结构无效。')
    }
    if (!isSafeBackupEntryPath(raw.path) || seenPaths.has(raw.path)) {
      throw new BackupContractError('INVALID_MANIFEST', '备份条目路径无效或重复。')
    }
    const expectedCategory = categoryForBackupPath(raw.path)
    if (expectedCategory === null || raw.category !== expectedCategory) {
      throw new BackupContractError('INVALID_MANIFEST', '备份条目分类与路径不匹配。')
    }
    if (!isNonNegativeInt(raw.byteLength, BACKUP_MAX_ENTRY_BYTES)) {
      throw new BackupContractError('INVALID_MANIFEST', '备份条目大小超出合法范围。')
    }
    if (raw.path === BACKUP_DATABASE_PATH) {
      if (raw.byteLength < 100) {
        throw new BackupContractError('INVALID_MANIFEST', '备份数据库条目大小无效。')
      }
      hasDatabase = true
    }
    seenPaths.add(raw.path)
    totalBytes += raw.byteLength
    if (!Number.isSafeInteger(totalBytes) || totalBytes > BACKUP_MAX_UNCOMPRESSED_BYTES) {
      throw new BackupContractError('INVALID_MANIFEST', '备份声明总大小超出上限。')
    }
    entries.push(Object.freeze({
      path: raw.path,
      category: expectedCategory,
      byteLength: raw.byteLength,
    }))
  }

  if (!hasDatabase) {
    throw new BackupContractError('INVALID_MANIFEST', '备份缺少核心数据库条目。')
  }
  if (rawCounts.entries !== entries.length || rawCounts.totalBytes !== totalBytes) {
    throw new BackupContractError('INVALID_MANIFEST', '备份清单统计与条目列表不一致。')
  }

  const counts: BackupManifestCounts = Object.freeze({
    books: rawCounts.books,
    deletedBooks: rawCounts.deletedBooks,
    annotations: rawCounts.annotations,
    tags: rawCounts.tags,
    readingSessions: rawCounts.readingSessions,
    coverAssets: rawCounts.coverAssets,
    entries: rawCounts.entries,
    totalBytes: rawCounts.totalBytes,
  })

  return Object.freeze({
    format: BACKUP_ARCHIVE_MAGIC,
    formatVersion: BACKUP_FORMAT_VERSION,
    encrypted: false,
    appVersion: value.appVersion,
    schemaVersion: value.schemaVersion,
    createdAt: value.createdAt,
    counts,
    entries: Object.freeze(entries),
  })
}

export function parseBackupChecksums(value: unknown): BackupChecksums {
  if (!isPlainRecord(value)) {
    throw new BackupContractError('INVALID_CHECKSUMS', '备份校验清单格式无效。')
  }
  if (Object.hasOwn(value, 'formatVersion') && value.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupContractError('UNSUPPORTED_VERSION', '当前版本不支持此校验清单版本。')
  }
  if (!hasExactKeys(value, ['formatVersion', 'algorithm', 'files']) ||
    value.algorithm !== 'sha256' || !isPlainRecord(value.files)) {
    throw new BackupContractError('INVALID_CHECKSUMS', '备份校验清单字段无效。')
  }
  const keys = Object.keys(value.files)
  if (keys.length === 0 || keys.length > BACKUP_MAX_ENTRY_COUNT + 1) {
    throw new BackupContractError('INVALID_CHECKSUMS', '备份校验清单条目数无效。')
  }
  const normalized: Record<string, string> = Object.create(null)
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key) || key === BACKUP_CHECKSUMS_PATH || !isSafeBackupEntryPath(key)) {
      throw new BackupContractError('INVALID_CHECKSUMS', '备份校验清单包含非法路径。')
    }
    const digest = value.files[key]
    if (!isBackupSha256(digest)) {
      throw new BackupContractError('INVALID_CHECKSUMS', '备份校验摘要格式无效。')
    }
    normalized[key] = digest
  }
  return Object.freeze({
    formatVersion: BACKUP_FORMAT_VERSION,
    algorithm: 'sha256',
    files: Object.freeze(normalized),
  })
}

export function validateBackupManifestChecksums(
  manifest: BackupManifest,
  checksums: BackupChecksums,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const expectedPaths = new Set<string>([BACKUP_MANIFEST_PATH, ...manifest.entries.map(entry => entry.path)])
  const actualPaths = Object.keys(checksums.files)
  if (actualPaths.length !== expectedPaths.size) {
    return { ok: false, reason: '校验清单条目数量与备份清单不匹配。' }
  }
  for (const expected of expectedPaths) {
    if (!Object.hasOwn(checksums.files, expected)) {
      return { ok: false, reason: `校验清单缺少条目摘要：${expected}` }
    }
  }
  return { ok: true }
}
