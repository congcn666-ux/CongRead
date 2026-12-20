// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { IMPORT_ERROR_CODES, ImportError, isImportErrorCode, toImportFailure } from '../../src/main/services/import/errors'

describe('产品级导入错误', () => {
  it('每个稳定错误码都有固定文案，结果冻结且只包含 code/message', () => {
    for (const code of IMPORT_ERROR_CODES) {
      const error = new ImportError(code), result = toImportFailure(error)
      expect(isImportErrorCode(code)).toBe(true)
      expect(result).toEqual({ code, message: error.message })
      expect(result.message.length).toBeGreaterThan(0)
      expect(Object.keys(result)).toEqual(['code', 'message'])
      expect(Object.isFrozen(result)).toBe(true)
    }
    expect(isImportErrorCode('UNKNOWN')).toBe(false)
    expect(isImportErrorCode(null)).toBe(false)
  })

  it('不把原始路径、正文、异常 message/stack/cause 转成产品错误', () => {
    const secret = new Error('C:/private/source.txt 私密正文')
    const error = new ImportError('FILE_NOT_READABLE', { cause: secret })
    error.message = secret.message
    error.stack = secret.stack
    const result = toImportFailure(error)
    expect(result.code).toBe('FILE_NOT_READABLE')
    expect(JSON.stringify(result)).not.toMatch(/private|source\.txt|私密正文|stack|cause/u)
    expect(error.cause).toBe(secret)
  })

  it('未知异常与伪造对象均安全降级，不能透传伪造的产品文案', () => {
    const expected = toImportFailure(new ImportError('INTERNAL_ERROR'))
    for (const candidate of [new Error('private'), 'private', null, undefined,
      { code: 'FILE_NOT_FOUND', message: 'private' },
      new Proxy({}, { getPrototypeOf() { throw new Error('private') } }),
    ]) expect(toImportFailure(candidate)).toEqual(expected)
    expect(toImportFailure(new ImportError('UNKNOWN' as never))).toEqual(expected)
  })

  it('异常 code getter 抛错或被替换为未知值仍使用安全错误', () => {
    const poisoned = Object.defineProperty(new ImportError('STORAGE_FAILED'), 'code', {
      get() { throw new Error('C:/private') },
    })
    const invalid = Object.defineProperty(new ImportError('STORAGE_FAILED'), 'code', { value: 'UNKNOWN' })
    const poisonedLimit = Object.defineProperty(new ImportError('CONTENT_TOO_LARGE'), 'limit', {
      get() { throw new Error('C:/private') },
    })
    const forgedLimit = Object.defineProperty(new ImportError('CONTENT_TOO_LARGE'), 'limit', { value: 'C:/private' })
    expect(toImportFailure(poisoned).code).toBe('INTERNAL_ERROR')
    expect(toImportFailure(invalid).code).toBe('INTERNAL_ERROR')
    expect(toImportFailure(poisonedLimit).code).toBe('INTERNAL_ERROR')
    expect(toImportFailure(forgedLimit)).toEqual({
      code: 'CONTENT_TOO_LARGE',
      message: '单本文件不能超过 20 MiB（20,971,520 字节）。',
    })
  })

  it('区分 20 MiB 文件上限与书内资源安全上限，同时不透传被篡改的文案', () => {
    const fileLimit = new ImportError('CONTENT_TOO_LARGE')
    const resourceLimit = new ImportError('CONTENT_TOO_LARGE', { limit: 'resource' })
    resourceLimit.message = 'C:/private/book.epub 正文'
    expect(toImportFailure(fileLimit)).toEqual({
      code: 'CONTENT_TOO_LARGE',
      message: '单本文件不能超过 20 MiB（20,971,520 字节）。',
    })
    expect(toImportFailure(resourceLimit)).toEqual({
      code: 'CONTENT_TOO_LARGE',
      message: '书内资源超出安全限制，无法导入。',
    })
  })
})
