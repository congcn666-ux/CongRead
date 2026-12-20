export const IMPORT_ERROR_CODES = [
  'INVALID_REQUEST', 'UNSUPPORTED_FORMAT', 'FILE_NOT_FOUND', 'FILE_NOT_READABLE',
  'EMPTY_FILE', 'CONTENT_TOO_LARGE', 'INVALID_CONTENT', 'DECODE_FAILED',
  'DUPLICATE_BOOK', 'PATH_NOT_ALLOWED', 'DRM_NOT_SUPPORTED', 'CANCELLED',
  'STORAGE_FAILED', 'RESOURCE_EXHAUSTED', 'INTERNAL_ERROR',
] as const

export type ImportErrorCode = (typeof IMPORT_ERROR_CODES)[number]
export type ImportContentLimit = 'file' | 'resource'

export interface ImportErrorOptions extends ErrorOptions {
  readonly limit?: ImportContentLimit
}

export interface ImportFailure {
  readonly code: ImportErrorCode
  readonly message: string
}

const RESOURCE_LIMIT_MESSAGE = '书内资源超出安全限制，无法导入。'

const MESSAGES: Readonly<Record<ImportErrorCode, string>> = Object.freeze({
  INVALID_REQUEST: '导入请求无效。',
  UNSUPPORTED_FORMAT: '暂不支持此文件格式。',
  FILE_NOT_FOUND: '找不到所选文件，它可能已被移动或删除。',
  FILE_NOT_READABLE: '无法读取所选文件，请检查访问权限。',
  EMPTY_FILE: '文件中没有可阅读的内容。',
  CONTENT_TOO_LARGE: '单本文件不能超过 20 MiB（20,971,520 字节）。',
  INVALID_CONTENT: '文件内容损坏或与所选格式不符。',
  DECODE_FAILED: '无法识别文本编码，请尝试其他编码。',
  DUPLICATE_BOOK: '这本书已经在书架中了。',
  PATH_NOT_ALLOWED: '所选路径不在允许的导入范围内。',
  DRM_NOT_SUPPORTED: '暂不支持受 DRM 保护的书籍。',
  CANCELLED: '已取消导入。',
  STORAGE_FAILED: '无法保存书籍，请检查磁盘空间后重试。',
  RESOURCE_EXHAUSTED: '后台任务已满，请稍后重试。',
  INTERNAL_ERROR: '导入失败，请稍后重试。',
})

const CODES: ReadonlySet<string> = new Set(IMPORT_ERROR_CODES)

export function isImportErrorCode(value: unknown): value is ImportErrorCode {
  return typeof value === 'string' && CODES.has(value)
}

export class ImportError extends Error {
  readonly code: ImportErrorCode
  readonly limit?: ImportContentLimit

  constructor(code: ImportErrorCode, options?: ImportErrorOptions) {
    const safeCode = isImportErrorCode(code) ? code : 'INTERNAL_ERROR'
    const limit = safeCode === 'CONTENT_TOO_LARGE' && options?.limit === 'resource' ? 'resource' : undefined
    super(limit === 'resource' ? RESOURCE_LIMIT_MESSAGE : MESSAGES[safeCode], options)
    this.name = 'ImportError'
    this.code = safeCode
    if (limit) this.limit = limit
  }
}

/** Only stable codes and fixed product messages may cross an IPC boundary. */
export function toImportFailure(error: unknown): ImportFailure {
  let code: ImportErrorCode = 'INTERNAL_ERROR'
  let message: string | undefined
  try {
    if (error instanceof ImportError) {
      const candidate = error.code
      if (isImportErrorCode(candidate)) {
        code = candidate
        if (code === 'CONTENT_TOO_LARGE' && error.limit === 'resource') {
          message = RESOURCE_LIMIT_MESSAGE
        }
      }
    }
  } catch {
    /* Untrusted exception objects are never inspected further. */
    code = 'INTERNAL_ERROR'
    message = undefined
  }
  return Object.freeze({ code, message: message ?? MESSAGES[code] })
}
