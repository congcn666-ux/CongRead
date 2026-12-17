export interface Tag {
  id: string
  name: string
}

export const MAX_TAG_NAME_LENGTH = 100
export const MAX_BOOK_TAGS = 100

export function normalizeTagName(input: unknown): string | null {
  if (typeof input !== 'string' || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(input)) return null
  const name = input.trim().normalize('NFC')
  return name && [...name].length <= MAX_TAG_NAME_LENGTH ? name : null
}
