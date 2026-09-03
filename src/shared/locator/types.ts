export const LOCATOR_SCHEMA_VERSION = 1 as const

export interface TextQuote {
  exact: string
  prefix?: string
  suffix?: string
}

interface LocatorBase {
  schemaVersion: typeof LOCATOR_SCHEMA_VERSION
  quote?: TextQuote
}

export interface TxtLocator extends LocatorBase {
  format: 'txt'
  offset: number
}

export interface EpubLocator extends LocatorBase {
  format: 'epub'
  cfi: string
  spineIndex: number
}

export interface PdfLocator extends LocatorBase {
  format: 'pdf'
  pageIndex: number
  x?: number
  y?: number
}

export type Locator = TxtLocator | EpubLocator | PdfLocator

const TEXT_QUOTE_KEYS = new Set(['exact', 'prefix', 'suffix'])

export function isTextQuote(value: unknown): value is TextQuote {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const quote = value as Record<string, unknown>
  return (
    Object.keys(quote).every((key) => TEXT_QUOTE_KEYS.has(key)) &&
    typeof quote.exact === 'string' &&
    quote.exact.length > 0 &&
    (quote.prefix === undefined || typeof quote.prefix === 'string') &&
    (quote.suffix === undefined || typeof quote.suffix === 'string')
  )
}
