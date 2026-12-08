export const READER_TYPOGRAPHY_LIMITS = {
  fontFamily: { minLength: 1, maxLength: 200 },
  fontSize: { min: 14, max: 34 },
  lineHeight: { min: 1, max: 3 },
  paragraphSpacing: { min: 0, max: 4 },
  contentWidth: { min: 320, max: 1600 },
} as const

export const READER_TEXT_ALIGNMENTS = ['left', 'justify'] as const
export type ReaderTextAlignment = (typeof READER_TEXT_ALIGNMENTS)[number]

export interface ReaderTypography {
  fontFamily: string | null
  fontSize: number
  lineHeight: number
  paragraphSpacing: number
  contentWidth: number
  textAlign: ReaderTextAlignment
}

export const DEFAULT_READER_TYPOGRAPHY = Object.freeze({
  fontFamily: null,
  fontSize: 20,
  lineHeight: 1.8,
  paragraphSpacing: 1,
  contentWidth: 760,
  textAlign: 'left',
} as const satisfies ReaderTypography)

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNumberInRange(value: unknown, { min, max }: { min: number; max: number }): value is number {
  return typeof value === 'number' && value >= min && value <= max
}

function isFontFamily(value: unknown): value is ReaderTypography['fontFamily'] {
  const { minLength, maxLength } = READER_TYPOGRAPHY_LIMITS.fontFamily
  return value === null || (typeof value === 'string' && value.length >= minLength && value.length <= maxLength)
}

function isFontSize(value: unknown): value is number {
  return isNumberInRange(value, READER_TYPOGRAPHY_LIMITS.fontSize) && Number.isInteger(value)
}

function isContentWidth(value: unknown): value is number {
  return isNumberInRange(value, READER_TYPOGRAPHY_LIMITS.contentWidth) && Number.isInteger(value)
}

function isTextAlign(value: unknown): value is ReaderTextAlignment {
  return READER_TEXT_ALIGNMENTS.some((alignment) => alignment === value)
}

export function isReaderTypography(value: unknown): value is ReaderTypography {
  return isRecord(value) &&
    isFontFamily(value.fontFamily) &&
    isFontSize(value.fontSize) &&
    isNumberInRange(value.lineHeight, READER_TYPOGRAPHY_LIMITS.lineHeight) &&
    isNumberInRange(value.paragraphSpacing, READER_TYPOGRAPHY_LIMITS.paragraphSpacing) &&
    isContentWidth(value.contentWidth) &&
    isTextAlign(value.textAlign)
}

export function normalizeReaderTypography(value: unknown): ReaderTypography {
  const input = isRecord(value) ? value : {}
  const defaults = DEFAULT_READER_TYPOGRAPHY
  return {
    fontFamily: isFontFamily(input.fontFamily) ? input.fontFamily : defaults.fontFamily,
    fontSize: isFontSize(input.fontSize) ? input.fontSize : defaults.fontSize,
    lineHeight: isNumberInRange(input.lineHeight, READER_TYPOGRAPHY_LIMITS.lineHeight)
      ? input.lineHeight : defaults.lineHeight,
    paragraphSpacing: isNumberInRange(input.paragraphSpacing, READER_TYPOGRAPHY_LIMITS.paragraphSpacing)
      ? input.paragraphSpacing : defaults.paragraphSpacing,
    contentWidth: isContentWidth(input.contentWidth) ? input.contentWidth : defaults.contentWidth,
    textAlign: isTextAlign(input.textAlign) ? input.textAlign : defaults.textAlign,
  }
}
