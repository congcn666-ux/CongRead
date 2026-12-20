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
  it('保持不支持格式、加密、损坏、体积限制、取消与乱码错误的稳定产品错误码', () => {
    expect(toLegacyImportError(new ImportError('UNSUPPORTED_FORMAT')).code).toBe('UNSUPPORTED_FILE')
    expect(toLegacyImportError(new ImportError('DRM_NOT_SUPPORTED'))).toMatchObject({
      code: 'DRM_NOT_SUPPORTED',
      message: '暂不支持受 DRM 保护的书籍。',
    })
    expect(toLegacyImportError(new ImportError('INVALID_CONTENT'))).toMatchObject({
      code: 'DECODE_FAILED',
      message: '文件内容损坏或与所选格式不符。',
    })
    expect(toLegacyImportError(new ImportError('CONTENT_TOO_LARGE'))).toMatchObject({ code: 'FILE_TOO_LARGE',
      message: '单本文件不能超过 20 MiB（20,971,520 字节）。' })
    expect(toLegacyImportError(new ImportError('CONTENT_TOO_LARGE', { limit: 'resource' }))).toMatchObject({
      code: 'FILE_TOO_LARGE',
      message: '书内资源超出安全限制，无法导入。',
    })
    expect(toLegacyImportError(new ImportError('CANCELLED')).code).toBe('CANCELLED')
    expect(toLegacyImportError(new ImportError('DECODE_FAILED')).code).toBe('DECODE_FAILED')
  })
})
