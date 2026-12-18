import path from 'node:path'
import { assertPdfHeader, pdfError } from '../../../shared/pdf/inspection'
import { ImportError } from '../../services/import/errors'
import { MAX_IMPORT_HEADER_BYTES, type ImportSource, type ProbeResult } from '../contracts'

export function toPdfImportError(error: unknown): ImportError {
  if (error instanceof ImportError) return error
  const mapped = pdfError(error)
  return new ImportError(mapped.code === 'PASSWORD_REQUIRED' ? 'DRM_NOT_SUPPORTED' : mapped.code)
}

export function probePdf(source: ImportSource): ProbeResult<'pdf'> {
  if (
    !source || typeof source.filePath !== 'string' || !path.isAbsolute(source.filePath) ||
    typeof source.fileName !== 'string' || source.fileName.length === 0 ||
    !Number.isSafeInteger(source.byteLength) || source.byteLength < 0 ||
    !(source.header instanceof Uint8Array) ||
    source.header.byteLength !== Math.min(source.byteLength, MAX_IMPORT_HEADER_BYTES) ||
    (source.readChunks !== undefined && typeof source.readChunks !== 'function')
  ) {
    throw new ImportError('INVALID_REQUEST')
  }
  if (path.extname(source.fileName).toLowerCase() !== '.pdf') return { matched: false }
  try {
    assertPdfHeader(source.header, source.byteLength)
  } catch (error) {
    throw toPdfImportError(error)
  }
  return { matched: true, format: 'pdf' }
}
