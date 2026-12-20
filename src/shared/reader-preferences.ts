import {
  DEFAULT_READER_SETTINGS,
  isReadingMode,
  type ReaderSettings,
  type ReadingMode,
} from './models'
import {
  DEFAULT_READER_TYPOGRAPHY,
  isReaderTypography,
  type ReaderTypography,
} from './reader-typography'

export interface BookPreferencesOverride extends Partial<ReaderTypography> {
  readingMode?: ReadingMode
}

const OVERRIDE_KEYS = new Set<keyof BookPreferencesOverride>([
  'fontFamily',
  'fontSize',
  'lineHeight',
  'paragraphSpacing',
  'contentWidth',
  'textAlign',
  'readingMode',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isValidOverrideField(key: keyof BookPreferencesOverride, value: unknown): boolean {
  if (key === 'readingMode') return isReadingMode(value)
  return isReaderTypography({ ...DEFAULT_READER_TYPOGRAPHY, [key]: value })
}

export function isBookPreferencesOverride(value: unknown): value is BookPreferencesOverride {
  if (!isPlainRecord(value)) return false
  for (const [key, fieldValue] of Object.entries(value)) {
    if (!OVERRIDE_KEYS.has(key as keyof BookPreferencesOverride)) return false
    if (fieldValue === undefined) continue
    if (!isValidOverrideField(key as keyof BookPreferencesOverride, fieldValue)) return false
  }
  return true
}

export function normalizeBookPreferencesOverride(value: unknown): BookPreferencesOverride {
  if (!isPlainRecord(value)) return {}
  const result: BookPreferencesOverride = {}
  for (const key of OVERRIDE_KEYS) {
    if (!Object.hasOwn(value, key)) continue
    const fieldValue = value[key]
    if (fieldValue !== undefined && isValidOverrideField(key, fieldValue)) {
      ;(result as Record<string, unknown>)[key] = fieldValue
    }
  }
  return result
}

export function hasBookPreferencesOverride(override: BookPreferencesOverride | null | undefined): boolean {
  if (!override) return false
  for (const key of OVERRIDE_KEYS) {
    if (Object.hasOwn(override, key) && override[key] !== undefined) return true
  }
  return false
}

export function mergeBookPreferencesOverride(
  current: BookPreferencesOverride | null | undefined,
  patch: BookPreferencesOverride | null,
): BookPreferencesOverride | null {
  if (patch === null) return null
  const merged: BookPreferencesOverride = { ...(current ?? {}) }
  for (const key of OVERRIDE_KEYS) {
    if (!Object.hasOwn(patch, key)) continue
    const nextValue = patch[key]
    if (nextValue === undefined) continue
    ;(merged as Record<string, unknown>)[key] = nextValue
  }
  return hasBookPreferencesOverride(merged) ? merged : null
}

/** Per-book overrides win over global settings; unset fields inherit global defaults. */
export function resolveEffectiveReaderPreferences(
  globalSettings: ReaderSettings,
  bookOverride: BookPreferencesOverride | null | undefined,
): ReaderSettings {
  const base: ReaderSettings = { ...DEFAULT_READER_SETTINGS, ...globalSettings }
  if (!bookOverride) return base
  return {
    ...base,
    ...(Object.hasOwn(bookOverride, 'fontFamily') && bookOverride.fontFamily !== undefined ? { fontFamily: bookOverride.fontFamily } : {}),
    ...(bookOverride.fontSize !== undefined ? { fontSize: bookOverride.fontSize } : {}),
    ...(bookOverride.lineHeight !== undefined ? { lineHeight: bookOverride.lineHeight } : {}),
    ...(bookOverride.paragraphSpacing !== undefined ? { paragraphSpacing: bookOverride.paragraphSpacing } : {}),
    ...(bookOverride.contentWidth !== undefined ? { contentWidth: bookOverride.contentWidth } : {}),
    ...(bookOverride.textAlign !== undefined ? { textAlign: bookOverride.textAlign } : {}),
    ...(bookOverride.readingMode !== undefined ? { readingMode: bookOverride.readingMode } : {}),
  }
}
