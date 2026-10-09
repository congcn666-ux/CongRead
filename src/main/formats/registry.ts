import { isBookFormat, type BookFormat } from '../../shared/domain'
import { ImportError } from '../services/import/errors'
import type { BookFormatAdapter } from './contracts'

const FORMATS: readonly BookFormat[] = Object.freeze(['txt', 'epub', 'pdf'])

export class FormatAdapterRegistrationError extends Error {
  constructor(readonly code: 'INVALID_ADAPTER' | 'DUPLICATE_FORMAT') {
    super(code === 'DUPLICATE_FORMAT' ? 'Format adapter already registered' : 'Invalid format adapter')
    this.name = 'FormatAdapterRegistrationError'
  }
}

function captureAdapter(adapter: BookFormatAdapter): BookFormatAdapter {
  try {
    if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) throw new Error()
    const { format, probe, import: importBook, getNavigation, getSearchDocuments, resolveLocator } = adapter
    if (!isBookFormat(format) || [probe, importBook, getNavigation, getSearchDocuments, resolveLocator]
      .some((method) => typeof method !== 'function')) throw new Error()
    // Preserve class/private-field receivers, while preventing later method replacement.
    return Object.freeze({
      format,
      probe: probe.bind(adapter),
      import: importBook.bind(adapter),
      getNavigation: getNavigation.bind(adapter),
      getSearchDocuments: getSearchDocuments.bind(adapter),
      resolveLocator: resolveLocator.bind(adapter),
    })
  } catch {
    throw new FormatAdapterRegistrationError('INVALID_ADAPTER')
  }
}

/** Instance-owned registry: no global registration survives an application restart. */
export class BookFormatAdapterRegistry {
  readonly #adapters = new Map<BookFormat, BookFormatAdapter>()

  constructor(adapters: readonly BookFormatAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter)
  }

  register(adapter: BookFormatAdapter): void {
    const captured = captureAdapter(adapter)
    if (this.#adapters.has(captured.format)) throw new FormatAdapterRegistrationError('DUPLICATE_FORMAT')
    this.#adapters.set(captured.format, captured)
  }

  has(format: unknown): boolean {
    return isBookFormat(format) && this.#adapters.has(format)
  }

  get(format: BookFormat): BookFormatAdapter {
    const adapter = isBookFormat(format) ? this.#adapters.get(format) : undefined
    if (!adapter) throw new ImportError('UNSUPPORTED_FORMAT')
    return adapter
  }

  listFormats(): readonly BookFormat[] {
    return Object.freeze(FORMATS.filter((format) => this.#adapters.has(format)))
  }
}
