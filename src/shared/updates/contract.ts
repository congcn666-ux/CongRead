import { compareAppVersions, isAppVersion, isStableVersion } from './version'

export const UPDATE_ERROR_CODES = [
  'OFFLINE',
  'MANIFEST_REJECTED',
  'SIGNATURE_REJECTED',
  'PACKAGE_REJECTED',
  'DOWNLOAD_INTERRUPTED',
  'MIGRATION_FAILED',
  'HEALTH_CHECK_FAILED',
  'CANCELLED',
] as const

export type UpdateErrorCode = typeof UPDATE_ERROR_CODES[number]

export const UPDATE_CHECK_STATES = ['disabled', 'current', 'available', 'failed'] as const
export type UpdateCheckState = typeof UPDATE_CHECK_STATES[number]

export const UPDATE_DOWNLOAD_PHASES = [
  'idle', 'awaiting-download', 'downloading', 'awaiting-install', 'installing', 'failed', 'cancelled',
] as const
export type UpdateDownloadPhase = typeof UPDATE_DOWNLOAD_PHASES[number]

export const MAX_UPDATE_SUMMARY_LENGTH = 1_000
export const MAX_UPDATE_BYTES = 1_073_741_824

export interface UpdateSettings {
  readonly checkOnStartup: boolean
}

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = Object.freeze({ checkOnStartup: true })

export interface UpdateRelease {
  readonly version: string
  readonly summary: string
  readonly bytes: number
}

export interface UpdateCheckResult {
  readonly state: UpdateCheckState
  readonly currentVersion: string
  readonly release: UpdateRelease | null
  readonly error: UpdateErrorCode | null
}

export interface UpdateDownloadStatus {
  readonly phase: UpdateDownloadPhase
  readonly receivedBytes: number
  readonly totalBytes: number | null
  readonly error: UpdateErrorCode | null
}

const PLAIN_TEXT = /^[^\p{Cc}\p{Cs}\u2028\u2029]+$/u
const FORMAT_TEXT = /\p{Cf}/u
const FAILURES = new Set<UpdateErrorCode>(UPDATE_ERROR_CODES.filter(code => code !== 'CANCELLED'))
const CHECK_FAILURES = new Set<UpdateErrorCode>(UPDATE_ERROR_CODES.filter(code =>
  code !== 'CANCELLED' && code !== 'DOWNLOAD_INTERRUPTED'))

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const present = Object.keys(value)
  return present.length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function bytes(value: unknown, max = MAX_UPDATE_BYTES): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
}

function openProgress(received: number, total: unknown): boolean {
  if (total === null) return received === 0
  return bytes(total) && total > 0 && received <= total
}

export function isUpdateErrorCode(value: unknown): value is UpdateErrorCode {
  return typeof value === 'string' && UPDATE_ERROR_CODES.some(code => code === value)
}

export function isUpdateSettings(value: unknown): value is UpdateSettings {
  return record(value) && exact(value, ['checkOnStartup']) && typeof value.checkOnStartup === 'boolean'
}

export function isUpdateRelease(value: unknown): value is UpdateRelease {
  return record(value) && exact(value, ['version', 'summary', 'bytes']) &&
    typeof value.version === 'string' && isStableVersion(value.version) &&
    typeof value.summary === 'string' && value.summary.trim().length > 0 &&
    value.summary.length <= MAX_UPDATE_SUMMARY_LENGTH && PLAIN_TEXT.test(value.summary) &&
    !FORMAT_TEXT.test(value.summary) && bytes(value.bytes) && value.bytes > 0
}

export function isUpdateCheckResult(value: unknown): value is UpdateCheckResult {
  if (!record(value) || !exact(value, ['state', 'currentVersion', 'release', 'error']) ||
      !UPDATE_CHECK_STATES.some(state => state === value.state) ||
      typeof value.currentVersion !== 'string' || !isAppVersion(value.currentVersion)) return false
  if (value.release !== null && !isUpdateRelease(value.release)) return false
  if (value.state === 'available') {
    return value.error === null && isUpdateRelease(value.release) &&
      compareAppVersions(value.currentVersion, value.release.version) < 0
  }
  if (value.state === 'failed') return value.release === null &&
    typeof value.error === 'string' && CHECK_FAILURES.has(value.error as UpdateErrorCode)
  return value.release === null && value.error === null
}

export function isUpdateDownloadStatus(value: unknown): value is UpdateDownloadStatus {
  if (!record(value) || !exact(value, ['phase', 'receivedBytes', 'totalBytes', 'error']) ||
      !UPDATE_DOWNLOAD_PHASES.some(phase => phase === value.phase) || !bytes(value.receivedBytes)) return false
  const total = value.totalBytes
  const known = bytes(total) && total > 0 && value.receivedBytes <= total
  switch (value.phase) {
    case 'idle':
      return value.receivedBytes === 0 && total === null && value.error === null
    case 'awaiting-download':
      return value.receivedBytes === 0 && known && value.error === null
    case 'downloading':
      return known && total !== value.receivedBytes && value.error === null
    case 'awaiting-install':
    case 'installing':
      return known && total === value.receivedBytes && value.error === null
    case 'failed':
      return openProgress(value.receivedBytes, total) && FAILURES.has(value.error as UpdateErrorCode)
    case 'cancelled':
      return openProgress(value.receivedBytes, total) && value.error === 'CANCELLED'
    default:
      return false
  }
}

export interface UpdatePromptSnapshot {
  readonly revision: number
  readonly consented: boolean
  readonly release: UpdateRelease | null
  readonly status: UpdateDownloadStatus
}

export function isUpdatePromptSnapshot(value: unknown): value is UpdatePromptSnapshot {
  if (!record(value) || !exact(value, ['revision', 'consented', 'release', 'status'])) return false
  if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0) return false
  if (typeof value.consented !== 'boolean' || (value.release !== null && !isUpdateRelease(value.release))) return false
  if (!isUpdateDownloadStatus(value.status)) return false
  const status = value.status
  if (status.phase === 'idle') return !value.consented && value.release === null
  if (status.phase === 'awaiting-download') {
    return value.release !== null && status.receivedBytes === 0 && status.totalBytes === value.release.bytes
  }
  if (status.phase === 'downloading') {
    return value.consented && value.release !== null && status.totalBytes === value.release.bytes && status.receivedBytes < value.release.bytes
  }
  if (status.phase === 'awaiting-install' || status.phase === 'installing') {
    return value.consented && value.release !== null && status.totalBytes === value.release.bytes && status.receivedBytes === value.release.bytes
  }
  if (status.phase === 'failed') return !value.consented && value.release === null && status.receivedBytes === 0
  if (status.phase === 'cancelled') return !value.consented && value.release === null && status.receivedBytes === 0
  return false
}
