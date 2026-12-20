import type { TextBlock } from './models'

export const DEFAULT_BLOCK_LENGTH = 1_500

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

export function foldAscii(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
}

export function isProbablyReadableText(text: string): boolean {
  if (text.includes('\u0000')) return false
  let controls = 0
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    const code = character.charCodeAt(0)
    if (code < 32 && character !== '\n' && character !== '\r' && character !== '\t') controls += 1
  }
  return controls / Math.max(1, text.length) < 0.01
}

/** 每个块保留原文的 UTF-16 偏移。块长为 1 时，完整代理对可独占 2 个单位。 */
export function splitTextIntoBlocks(text: string, maxLength = DEFAULT_BLOCK_LENGTH): TextBlock[] {
  if (!text) return []
  if (!Number.isFinite(maxLength) || maxLength < 1) throw new Error('maxLength 必须是正整数')

  const blockLength = Math.floor(maxLength)
  const blocks: TextBlock[] = []
  let start = 0
  while (start < text.length) {
    const newline = text.indexOf('\n', start)
    const lineEnd = newline === -1 ? text.length : newline + 1
    while (start < lineEnd) {
      let end = Math.min(start + blockLength, lineEnd)
      if (end < lineEnd) {
        const before = text.charCodeAt(end - 1)
        const after = text.charCodeAt(end)
        if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
          end += blockLength === 1 ? 1 : -1
        }
      }
      blocks.push({ id: `${start}-${end}`, text: text.slice(start, end), startOffset: start, endOffset: end })
      start = end
    }
  }

  return blocks
}

export function findBlockIndexForOffset(blocks: TextBlock[], anchorOffset: number): number {
  if (blocks.length === 0) return 0
  const offset = Math.max(0, anchorOffset)
  let low = 0
  let high = blocks.length - 1

  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const block = blocks[middle]
    if (offset < block.startOffset) high = middle - 1
    else if (offset >= block.endOffset) low = middle + 1
    else return middle
  }

  return Math.min(blocks.length - 1, Math.max(0, low))
}

export function titleFromFileName(fileName: string): string {
  const withoutExtension = fileName.replace(/\.txt$/i, '').trim()
  return withoutExtension || '未命名书籍'
}
