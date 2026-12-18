export const BACKUP_FILE_EXTENSION = '.congread-backup' as const
export const BACKUP_ARCHIVE_MAGIC = 'congread-backup' as const
export const BACKUP_FORMAT_VERSION = 1 as const
export const BACKUP_MANIFEST_PATH = 'manifest.json' as const
export const BACKUP_DATABASE_PATH = 'database.sqlite' as const
export const BACKUP_CHECKSUMS_PATH = 'checksums.json' as const

export const BACKUP_MAX_ENTRY_COUNT = 20_000
export const BACKUP_MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024
export const BACKUP_MAX_UNCOMPRESSED_BYTES = 4 * 1024 * 1024 * 1024
export const BACKUP_MAX_ENTRY_BYTES = 512 * 1024 * 1024
export const BACKUP_MAX_METADATA_BYTES = 8 * 1024 * 1024
export const BACKUP_MAX_COMPRESSION_RATIO = 100
export const BACKUP_MAX_PATH_LENGTH = 512

export const BACKUP_ENTRY_CATEGORIES = ['database', 'book', 'cover'] as const
export type BackupEntryCategory = (typeof BACKUP_ENTRY_CATEGORIES)[number]

export interface BackupManifestEntry {
  readonly path: string
  readonly category: BackupEntryCategory
  readonly byteLength: number
}

export interface BackupManifestCounts {
  readonly books: number
  readonly deletedBooks: number
  readonly annotations: number
  readonly tags: number
  readonly readingSessions: number
  readonly coverAssets: number
  readonly entries: number
  readonly totalBytes: number
}

export interface BackupManifest {
  readonly format: typeof BACKUP_ARCHIVE_MAGIC
  readonly formatVersion: typeof BACKUP_FORMAT_VERSION
  readonly encrypted: false
  readonly appVersion: string
  readonly schemaVersion: number
  readonly createdAt: string
  readonly counts: BackupManifestCounts
  readonly entries: readonly BackupManifestEntry[]
}

export interface BackupChecksums {
  readonly formatVersion: typeof BACKUP_FORMAT_VERSION
  readonly algorithm: 'sha256'
  readonly files: Readonly<Record<string, string>>
}
