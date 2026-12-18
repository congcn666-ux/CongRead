import type { ProductErrorCode } from '../../../shared/models'
import { AppError } from '../errors'
import { ImportError, toImportFailure, type ImportErrorCode } from './errors'

const LEGACY_CODES: Readonly<Record<ImportErrorCode, ProductErrorCode>> = Object.freeze({
  INVALID_REQUEST: 'INVALID_REQUEST', UNSUPPORTED_FORMAT: 'UNSUPPORTED_FILE',
  FILE_NOT_FOUND: 'FILE_NOT_FOUND', FILE_NOT_READABLE: 'FILE_NOT_READABLE',
  EMPTY_FILE: 'EMPTY_FILE', CONTENT_TOO_LARGE: 'FILE_TOO_LARGE',
  INVALID_CONTENT: 'DECODE_FAILED', DECODE_FAILED: 'DECODE_FAILED', DUPLICATE_BOOK: 'DUPLICATE_BOOK',
  PATH_NOT_ALLOWED: 'FILE_NOT_READABLE', DRM_NOT_SUPPORTED: 'DRM_NOT_SUPPORTED', CANCELLED: 'CANCELLED',
  STORAGE_FAILED: 'STORAGE_FAILED', RESOURCE_EXHAUSTED: 'STORAGE_FAILED', INTERNAL_ERROR: 'STORAGE_FAILED',
})

export function toLegacyImportError(error: ImportError): AppError {
  const failure = toImportFailure(error)
  const code = LEGACY_CODES[failure.code]
  const message = code === 'FILE_TOO_LARGE' ? '文件超过 20 MB，暂时无法导入。' : failure.message
  return new AppError(code, message, { cause: error })
}
