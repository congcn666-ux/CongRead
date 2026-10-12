import { scanTxtChapterCandidates, type ChapterAnalysisOptions, type ChapterNumberStyle, type TxtChapterCandidate } from './candidates'

export const TXT_CHAPTER_RULE_VERSION = 1
export const TXT_CHAPTER_SCORE_THRESHOLD = 6
export const MAX_CHAPTER_TITLE_UNITS = 64
export const MAX_CHAPTER_NUMBER = 999_999
const digits = '零一二三四五六七八九'
function chineseGroup(value: number, omitLeadingOne: boolean): string {
  let output = '', zero = false
  for (const [power, unit] of [[1000, '千'], [100, '百'], [10, '十'], [1, '']] as const) {
    const digit = Math.floor(value / power) % 10
    if (digit === 0) { if (output) zero = true; continue }
    if (zero) output += '零'
    output += (omitLeadingOne && output === '' && power === 10 && digit === 1 ? '' : digits[digit]) + unit
    zero = false
  }
  return output
}
function chineseNumber(value: number): string {
  if (value < 10_000) return chineseGroup(value, value < 20)
  const high = Math.floor(value / 10_000), low = value % 10_000
  return chineseGroup(high, high < 20) + '万' + (low === 0 ? '' : (low < 1000 ? '零' : '') + chineseGroup(low, false))
}
/** Parse bounded positive canonical numbering, never eval or partial parseInt acceptance. */
export function parseChapterNumber(text: string, style: ChapterNumberStyle): number | null {
  let value: number
  if (style === 'arabic' || style === 'fullwidth') {
    if (!(style === 'arabic' ? /^[0-9]+$/ : /^[０-９]+$/).test(text) || text.length > 12) return null
    value = Number(style === 'fullwidth' ? text.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0)) : text)
  } else if (style === 'roman') {
    const roman = text.toUpperCase()
    if (!roman || !/^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/.test(roman)) return null
    const values: Readonly<Record<string, number>> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 }
    value = [...roman].reduce((sum, letter, index) => sum + (values[letter]! < (values[roman[index + 1]!] ?? 0) ? -values[letter]! : values[letter]!), 0)
  } else {
    if (!/^[零〇一二三四五六七八九十百千万两]+$/.test(text) || text.length > 24) return null
    const normalized = text.replace(/〇/g, '零').replace(/两/g, '二')
    if (/^[零一二三四五六七八九]+$/.test(normalized)) value = Number([...normalized].map((digit) => digits.indexOf(digit)).join(''))
    else {
      let total = 0, section = 0, digit = 0
      const units: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1000, 万: 10_000 }
      for (const character of normalized) {
        const index = digits.indexOf(character)
        if (index >= 0) digit = index
        else if (character === '万') { total += (section + digit || 1) * 10_000; section = 0; digit = 0 }
        else { section += (digit || 1) * units[character]!; digit = 0 }
      }
      value = total + section + digit
      // Reformat to reject duplicate/reversed units, missing zero placeholders and ambiguous omissions.
      const canonical = chineseNumber(value)
      if (normalized !== canonical && !(normalized.startsWith('一十') && normalized.slice(1) === canonical)) return null
    }
  }
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_CHAPTER_NUMBER ? value : null
}
export interface QualifiedTxtChapterCandidate {
  readonly candidate: TxtChapterCandidate
  readonly number: number
  readonly score: number
}
export function scoreTxtChapterCandidate(candidate: TxtChapterCandidate) {
  const number = parseChapterNumber(candidate.numberText, candidate.numberStyle), features = candidate.features
  if (number === null || features.titleLength > MAX_CHAPTER_TITLE_UNITS) return Object.freeze({ number, score: 0, accepted: false })
  const score = 4 + (features.titleLength <= 32 ? 2 : 1) +
    (features.sentencePunctuationCount === 0 ? 1 : -2 * features.sentencePunctuationCount) +
    (features.hasDelimiter || features.tailLength === 0 ? 2 : -2) + Number(features.blankBefore) + Number(features.blankAfter) -
    (/[。.]+$/.test(candidate.title) ? 3 : 0)
  return Object.freeze({ number, score, accepted: score >= TXT_CHAPTER_SCORE_THRESHOLD })
}
/** No persistence/UI here; rejected candidates are not silently turned into navigation roots. */
export function* selectTxtChapterCandidates(text: string, options: ChapterAnalysisOptions = {}): IterableIterator<QualifiedTxtChapterCandidate> {
  for (const candidate of scanTxtChapterCandidates(text, options)) {
    const result = scoreTxtChapterCandidate(candidate)
    if (result.accepted && result.number !== null) yield Object.freeze({ candidate, number: result.number, score: result.score })
  }
}
