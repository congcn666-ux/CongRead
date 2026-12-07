import { SEARCH_CHUNK_LENGTH } from '../../src/main/services/search/contracts'
import type { BenchmarkExpectation } from './search-benchmark'

/** Independent of search responses and of the panel's DOM. The fixture is one TXT body. */
export function expectedReaderPage(text: string, keyword: string, expected: BenchmarkExpectation) {
  const low = (offset: number) => text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff
  let chunkStart = 0
  let chunkEnd = SEARCH_CHUNK_LENGTH
  if (low(chunkEnd)) --chunkEnd
  const rows = expected.offsets.map((offset, index) => {
    while (offset >= chunkEnd) {
      chunkStart = chunkEnd
      chunkEnd += SEARCH_CHUNK_LENGTH
      if (low(chunkEnd)) --chunkEnd
    }
    let from = Math.max(chunkStart, offset - 24)
    if (low(from)) ++from
    const matchEnd = offset + keyword.length
    let to = Math.min(text.length, matchEnd + 80)
    if (low(to)) --to
    return { number: String(index + 1) + '.', before: (from > chunkStart ? '…' : '') + text.slice(from, offset),
      match: text.slice(offset, matchEnd), after: text.slice(matchEnd, to) + (to < text.length ? '…' : '') }
  })
  const status = expected.total === 0 ? '未找到匹配内容。' :
    '共 ' + expected.total + ' 处匹配，尚未定位。显示第 1–' + rows.length + ' 项。'
  return { status, rows }
}

/** CDP supplies epoch seconds, renderer events use timeOrigin + DOMHighResTimeStamp (ms). */
export function readerFrameElapsed(enterMs: number, loadingMs: number, readyMs: number, frameSeconds: number) {
  const frameMs = frameSeconds * 1000
  if (![enterMs, loadingMs, readyMs, frameMs].every(Number.isFinite) ||
    enterMs <= 0 || loadingMs < enterMs || readyMs < loadingMs || frameMs < readyMs) {
    throw new Error('Invalid reader frame chronology')
  }
  return frameMs - enterMs
}
