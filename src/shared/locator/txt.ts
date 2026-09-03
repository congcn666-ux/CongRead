import { LOCATOR_SCHEMA_VERSION, isTextQuote, type TextQuote, type TxtLocator } from './types'

const TXT_LOCATOR_KEYS = new Set(['schemaVersion', 'format', 'offset', 'quote'])

export class LocatorValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocatorValidationError'
  }
}

function hasOnlyKeys(record: Record<string, unknown>, allowedKeys: ReadonlySet<string>): boolean {
  return Object.keys(record).every((key) => allowedKeys.has(key))
}

function isValidContentLength(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

export function isTxtLocator(value: unknown, contentLength?: number): value is TxtLocator {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (contentLength !== undefined && !isValidContentLength(contentLength)) return false
  const locator = value as Record<string, unknown>
  return (
    hasOnlyKeys(locator, TXT_LOCATOR_KEYS) &&
    locator.schemaVersion === LOCATOR_SCHEMA_VERSION &&
    locator.format === 'txt' &&
    typeof locator.offset === 'number' &&
    Number.isSafeInteger(locator.offset) &&
    locator.offset >= 0 &&
    (contentLength === undefined || locator.offset <= contentLength) &&
    (locator.quote === undefined || isTextQuote(locator.quote))
  )
}

function assertTxtLocator(value: unknown, contentLength?: number): asserts value is TxtLocator {
  if (!isTxtLocator(value, contentLength)) {
    throw new LocatorValidationError('Invalid TXT locator')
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
  assertTxtLocator(locator, contentLength)
  return locator
}

export function serializeTxtLocator(locator: TxtLocator, contentLength?: number): string {
  assertTxtLocator(locator, contentLength)
  return JSON.stringify(locator)
}

export function deserializeTxtLocator(serialized: string, contentLength?: number): TxtLocator {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch {
    throw new LocatorValidationError('Invalid TXT locator JSON')
  }
  assertTxtLocator(value, contentLength)
  return value
}
