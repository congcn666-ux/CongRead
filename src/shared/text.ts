import type { TextBlock } from './models'

export const DEFAULT_BLOCK_LENGTH = 1_500

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n')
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

function splitLongPart(text: string, startOffset: number, maxLength: number): TextBlock[] {
  const blocks: TextBlock[] = []
  for (let index = 0; index < text.length; index += maxLength) {
    const chunk = text.slice(index, index + maxLength)
    const start = startOffset + index
    blocks.push({
      id: `${start}-${start + chunk.length}`,
      text: chunk,
      startOffset: start,
      endOffset: start + chunk.length,
    })
  }
  return blocks
}

export function splitTextIntoBlocks(text: string, maxLength = DEFAULT_BLOCK_LENGTH): TextBlock[] {
  if (!text) return []
  if (!Number.isFinite(maxLength) || maxLength < 1) throw new Error('maxLength 必须是正整数')

  const blocks: TextBlock[] = []
  const parts = text.match(/.*(?:\n|$)/g)?.filter(Boolean) ?? [text]
  let offset = 0

  for (const part of parts) {
    blocks.push(...splitLongPart(part, offset, Math.floor(maxLength)))
    offset += part.length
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
