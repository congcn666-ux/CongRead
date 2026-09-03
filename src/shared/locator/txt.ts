import { LOCATOR_SCHEMA_VERSION, isTextQuote, type TextQuote, type TxtLocator } from './types'
import { LocatorValidationError } from './errors'

const TXT_LOCATOR_KEYS = new Set(['schemaVersion', 'format', 'offset', 'quote'])

function hasOnlyKeys(record: Record<string, unknown>, allowedKeys: ReadonlySet<string>): boolean {
  return Object.keys(record).every((key) => allowedKeys.has(key))
}

function isValidContentLength(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

export function isTxtLocator(value: unknown): value is TxtLocator {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const locator = value as Record<string, unknown>
  return (
    hasOnlyKeys(locator, TXT_LOCATOR_KEYS) &&
    locator.schemaVersion === LOCATOR_SCHEMA_VERSION &&
    locator.format === 'txt' &&
    typeof locator.offset === 'number' &&
    Number.isSafeInteger(locator.offset) &&
    locator.offset >= 0 &&
    (locator.quote === undefined || isTextQuote(locator.quote))
  )
}

export function isTxtLocatorWithinBounds(value: unknown, contentLength: number): value is TxtLocator {
  return isValidContentLength(contentLength) && isTxtLocator(value) && value.offset <= contentLength
}

function assertTxtLocator(value: unknown): asserts value is TxtLocator {
  if (!isTxtLocator(value)) {
    throw new LocatorValidationError('Invalid TXT locator')
  }
}

function assertTxtLocatorWithinBounds(value: unknown, contentLength: number): asserts value is TxtLocator {
  if (!isTxtLocatorWithinBounds(value, contentLength)) {
    throw new LocatorValidationError('TXT locator is outside content bounds')
  }
}

export function createTxtLocator(
  offset: number,
  contentLength: number,
  quote?: TextQuote,
): TxtLocator {
  const locator: TxtLocator = {
    schemaVersion: LOCATOR_SCHEMA_VERSION,
    format: 'txt',
    offset,
    ...(quote === undefined ? {} : { quote }),
  }
  assertTxtLocatorWithinBounds(locator, contentLength)
  return locator
}

export function serializeTxtLocator(locator: TxtLocator): string {
  assertTxtLocator(locator)
  return JSON.stringify(locator)
}

export function deserializeTxtLocator(serialized: string): TxtLocator {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch {
    throw new LocatorValidationError('Invalid TXT locator JSON')
  }
  assertTxtLocator(value)
  return value
}

export function deserializeTxtLocatorWithinBounds(serialized: string, contentLength: number): TxtLocator {
  const locator = deserializeTxtLocator(serialized)
  assertTxtLocatorWithinBounds(locator, contentLength)
  return locator
}
