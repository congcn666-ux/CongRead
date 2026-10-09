import { describe, expect, it } from 'vitest'
import { IMPORT_ERROR_CODES, ImportError } from '../../src/main/services/import/errors'
import { toLegacyImportError } from '../../src/main/services/import/legacy-errors'
import { AppError, productError } from '../../src/main/services/errors'

describe('MVP 导入错误兼容桥', () => {
  it('全部新错误都映射到既有产品错误，不泄露底层异常', () => {
    for (const code of IMPORT_ERROR_CODES) {
      const underlying = new ImportError(code, { cause: new Error('C:/private/source.txt 正文') })
      underlying.message = 'C:/private/source.txt 正文'
      const legacy = toLegacyImportError(underlying)
      expect(legacy).toBeInstanceOf(AppError)
      expect(legacy.cause).toBe(underlying)
      expect(productError(legacy).code).toBeTruthy()
      expect(JSON.stringify(productError(legacy))).not.toMatch(/private|source\.txt|正文/u)
    }
  })
  it('保持不支持格式、体积限制、取消与乱码错误的 MVP 错误码', () => {
    expect(toLegacyImportError(new ImportError('UNSUPPORTED_FORMAT')).code).toBe('UNSUPPORTED_FILE')
    expect(toLegacyImportError(new ImportError('CONTENT_TOO_LARGE'))).toMatchObject({ code: 'FILE_TOO_LARGE',
      message: '文件超过 20 MB，暂时无法导入。' })
    expect(toLegacyImportError(new ImportError('CANCELLED')).code).toBe('CANCELLED')
    expect(toLegacyImportError(new ImportError('DECODE_FAILED')).code).toBe('DECODE_FAILED')
  })
})
