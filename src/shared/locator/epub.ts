import { LocatorValidationError } from './errors'
import { LOCATOR_SCHEMA_VERSION, isTextQuote, type EpubLocator, type TextQuote } from './types'

const EPUB_LOCATOR_KEYS = new Set(['schemaVersion', 'format', 'cfi', 'spineIndex', 'quote'])

function hasOnlyKeys(record: Record<string, unknown>): boolean {
  return Object.keys(record).every((key) => EPUB_LOCATOR_KEYS.has(key))
}

export function isEpubLocator(value: unknown): value is EpubLocator {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const locator = value as Record<string, unknown>
  return (
    hasOnlyKeys(locator) &&
    locator.schemaVersion === LOCATOR_SCHEMA_VERSION &&
    locator.format === 'epub' &&
    typeof locator.cfi === 'string' &&
    locator.cfi.trim().length > 0 &&
    typeof locator.spineIndex === 'number' &&
    Number.isSafeInteger(locator.spineIndex) &&
    locator.spineIndex >= 0 &&
    (locator.quote === undefined || isTextQuote(locator.quote))
  )
}

function assertEpubLocator(value: unknown): asserts value is EpubLocator {
  if (!isEpubLocator(value)) throw new LocatorValidationError('Invalid EPUB locator')
}

export function createEpubLocator(cfi: string, spineIndex: number, quote?: TextQuote): EpubLocator {
  const locator: EpubLocator = {
    schemaVersion: LOCATOR_SCHEMA_VERSION,
    format: 'epub',
    cfi,
    spineIndex,
    ...(quote === undefined ? {} : { quote }),
  }
  assertEpubLocator(locator)
  return locator
}

export function serializeEpubLocator(locator: EpubLocator): string {
  assertEpubLocator(locator)
  return JSON.stringify(locator)
}

export function deserializeEpubLocator(serialized: string): EpubLocator {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch {
    throw new LocatorValidationError('Invalid EPUB locator JSON')
  }
  assertEpubLocator(value)
  return value
}
