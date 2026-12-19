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
const FAILURES = new Set<UpdateErrorCode>(UPDATE_ERROR_CODES.filter(code => code !== 'CANCELLED'))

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
    bytes(value.bytes) && value.bytes > 0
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
  if (value.state === 'failed') return value.release === null && isUpdateErrorCode(value.error)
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
      return (total === null || known) && FAILURES.has(value.error as UpdateErrorCode)
    case 'cancelled':
      return (total === null || known) && value.error === 'CANCELLED'
    default:
      return false
  }
}
