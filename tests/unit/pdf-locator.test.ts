import { describe, expect, it } from 'vitest'
import {
  LOCATOR_SCHEMA_VERSION,
  LocatorValidationError,
  createPdfLocator,
  deserializePdfLocator,
  serializePdfLocator,
} from '../../src/shared/locator'

describe('PDF Locator', () => {
  it('创建并稳定往返页码与归一化坐标', () => {
    const locator = createPdfLocator(3, { x: 0.25, y: 1 }, { exact: '页内文字' })
    expect(deserializePdfLocator(serializePdfLocator(locator))).toEqual(locator)
  })

  it('拒绝负页码、非整数页码和越界坐标', () => {
    expect(() => createPdfLocator(-1)).toThrow(LocatorValidationError)
    expect(() => createPdfLocator(1.5)).toThrow(LocatorValidationError)
    expect(() => createPdfLocator(0, { x: -0.01 })).toThrow(LocatorValidationError)
    expect(() => createPdfLocator(0, { y: 1.01 })).toThrow(LocatorValidationError)
  })

  it('接受坐标边界并拒绝未知字段或版本', () => {
    expect(createPdfLocator(0, { x: 0, y: 1 })).toMatchObject({ x: 0, y: 1 })
    expect(() => deserializePdfLocator(JSON.stringify({
      schemaVersion: LOCATOR_SCHEMA_VERSION,
      format: 'pdf',
      pageIndex: 0,
      width: 0.5,
    }))).toThrow(LocatorValidationError)
    expect(() => deserializePdfLocator(JSON.stringify({
      schemaVersion: 2,
      format: 'pdf',
      pageIndex: 0,
    }))).toThrow(LocatorValidationError)
  })
})
