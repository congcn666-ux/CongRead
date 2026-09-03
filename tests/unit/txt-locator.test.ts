import { describe, expect, it } from 'vitest'
import {
  LOCATOR_SCHEMA_VERSION,
  LocatorValidationError,
  createTxtLocator,
  deserializeTxtLocator,
  deserializeTxtLocatorWithinBounds,
  serializeTxtLocator,
} from '../../src/shared/locator'

describe('TXT Locator', () => {
  it('创建并稳定往返带引用文本的 Locator', () => {
    const locator = createTxtLocator(4, 10, { exact: '山川', prefix: '见', suffix: '湖海' })
    expect(deserializeTxtLocatorWithinBounds(serializeTxtLocator(locator), 10)).toEqual(locator)
  })

  it('无正文上下文时只校验结构，显式边界 API 才拒绝越界', () => {
    const serialized = JSON.stringify({
      schemaVersion: LOCATOR_SCHEMA_VERSION,
      format: 'txt',
      offset: 11,
    })
    expect(deserializeTxtLocator(serialized).offset).toBe(11)
    expect(() => deserializeTxtLocatorWithinBounds(serialized, 10)).toThrow(LocatorValidationError)
  })

  it('递归拒绝引用文本中的未知字段', () => {
    expect(() => deserializeTxtLocator(JSON.stringify({
      schemaVersion: LOCATOR_SCHEMA_VERSION,
      format: 'txt',
      offset: 1,
      quote: { exact: '正文', path: 'C:\\secret.txt' },
    }))).toThrow(LocatorValidationError)
  })

  it('拒绝负偏移和超过正文长度的偏移', () => {
    expect(() => createTxtLocator(-1, 10)).toThrow(LocatorValidationError)
    expect(() => createTxtLocator(11, 10)).toThrow(LocatorValidationError)
    expect(() => createTxtLocator(10, 10)).not.toThrow()
  })

  it('拒绝未知版本与未知字段', () => {
    expect(() => deserializeTxtLocator(JSON.stringify({
      schemaVersion: LOCATOR_SCHEMA_VERSION + 1,
      format: 'txt',
      offset: 1,
    }))).toThrow(LocatorValidationError)
    expect(() => deserializeTxtLocator(JSON.stringify({
      schemaVersion: LOCATOR_SCHEMA_VERSION,
      format: 'txt',
      offset: 1,
      path: 'C:\\secret.txt',
    }))).toThrow(LocatorValidationError)
  })
})
