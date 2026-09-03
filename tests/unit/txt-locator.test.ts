import { describe, expect, it } from 'vitest'
import {
  LOCATOR_SCHEMA_VERSION,
  LocatorValidationError,
  createTxtLocator,
  deserializeTxtLocator,
  serializeTxtLocator,
} from '../../src/shared/locator'

describe('TXT Locator', () => {
  it('创建并稳定往返带引用文本的 Locator', () => {
    const locator = createTxtLocator(4, 10, { exact: '山川', prefix: '见', suffix: '湖海' })
    expect(deserializeTxtLocator(serializeTxtLocator(locator), 10)).toEqual(locator)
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
