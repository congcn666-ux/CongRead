import { LocatorValidationError } from './errors'
import { LOCATOR_SCHEMA_VERSION, isTextQuote, type PdfLocator, type TextQuote } from './types'

const PDF_LOCATOR_KEYS = new Set(['schemaVersion', 'format', 'pageIndex', 'x', 'y', 'quote'])

function isNormalizedCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

export function isPdfLocator(value: unknown): value is PdfLocator {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const locator = value as Record<string, unknown>
  return (
    Object.keys(locator).every((key) => PDF_LOCATOR_KEYS.has(key)) &&
    locator.schemaVersion === LOCATOR_SCHEMA_VERSION &&
    locator.format === 'pdf' &&
    typeof locator.pageIndex === 'number' &&
    Number.isSafeInteger(locator.pageIndex) &&
    locator.pageIndex >= 0 &&
    (locator.x === undefined || isNormalizedCoordinate(locator.x)) &&
    (locator.y === undefined || isNormalizedCoordinate(locator.y)) &&
    (locator.quote === undefined || isTextQuote(locator.quote))
  )
}

function assertPdfLocator(value: unknown): asserts value is PdfLocator {
  if (!isPdfLocator(value)) throw new LocatorValidationError('Invalid PDF locator')
}

export function createPdfLocator(
  pageIndex: number,
  coordinates: { x?: number; y?: number } = {},
  quote?: TextQuote,
): PdfLocator {
  const locator: PdfLocator = {
    schemaVersion: LOCATOR_SCHEMA_VERSION,
    format: 'pdf',
    pageIndex,
    ...(coordinates.x === undefined ? {} : { x: coordinates.x }),
    ...(coordinates.y === undefined ? {} : { y: coordinates.y }),
    ...(quote === undefined ? {} : { quote }),
  }
  assertPdfLocator(locator)
  return locator
}

export function serializePdfLocator(locator: PdfLocator): string {
  assertPdfLocator(locator)
  return JSON.stringify(locator)
}

export function deserializePdfLocator(serialized: string): PdfLocator {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch {
    throw new LocatorValidationError('Invalid PDF locator JSON')
  }
  assertPdfLocator(value)
  return value
}
