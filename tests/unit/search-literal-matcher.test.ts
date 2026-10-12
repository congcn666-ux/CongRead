// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createLiteralMatcher } from '../../src/main/services/search/literal-matcher'

function oracle(text: string, keyword: string, owned = text.length): number[] {
  const fold = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
  const body = fold(text), needle = fold(keyword), offsets: number[] = []
  for (let offset = body.indexOf(needle); offset >= 0 && offset < owned; offset = body.indexOf(needle, offset + 1)) offsets.push(offset)
  return offsets
}
function actual(text: string, keyword: string, owned = text.length) { return [...createLiteralMatcher(keyword)(text, owned)] }

describe('ASCII-only 原文字面匹配，无整块归一副本', () => {
  it.each(['CONGREAD', 'eader', 'A', 'aa', '阅读', '🚀A', 'AÄ', 'Aä', 'Aİ', 'Ai', 'Ak', 'AK', 'AΣ', 'Aσ', 'Aß', 'ASS'])(
    '保持 ASCII 大小写和全部非 ASCII 原样语义：%s', (keyword) => {
      const text = 'CongRead READER aaaa 阅读 🚀a AÄ aä aİ ai aK ak aΣ aσ aß ASS'
      expect(actual(text, keyword)).toEqual(oracle(text, keyword))
    })
  it.each(['100%_" OR *', 'a.b', 'a+b', 'a*b', 'a?b', 'a^b', 'a$b', 'a(b)', 'a[b]', 'a{2}', 'a|b', 'a\\b', 'a/b', '(a+)+$', '[A-Z]', 'a\nb'])(
    '正则/FTS 元字符只按原文字面匹配：%s', (keyword) => {
      const text = `前${keyword} 后${keyword.replace(/[a-z]/g, (letter) => letter.toUpperCase())} 其他文本 aaaab aab`
      expect(actual(text, keyword)).toEqual(oracle(text, keyword))
    })
  it('NUL 后命中、UTF-16 位置、重叠计数与跨块拥有边界保持不变', () => {
    const text = '🚀\0aAaAa🚀阅读'
    expect(actual(text, 'aa')).toEqual([3, 4, 5, 6])
    expect(actual(text, 'aa', 5)).toEqual([3, 4])
    expect(actual(text, '🚀阅')).toEqual([8])
    expect(actual(text, 'a', 0)).toEqual([])
  })
  it('同一查询的交错分块迭代不共享 lastIndex，重复查询不遗留状态', () => {
    const matches = createLiteralMatcher('aa'), first = matches('AaAa', 4)[Symbol.iterator](), second = matches('xAAa', 4)[Symbol.iterator]()
    expect(first.next().value).toBe(0); expect(second.next().value).toBe(1)
    expect(first.next().value).toBe(1); expect(second.next().value).toBe(2)
    expect(first.next().value).toBe(2); expect(second.next().done).toBe(true)
    expect([...matches('AaAa', 4)]).toEqual([0, 1, 2])
  })
  it('确定性混合字符的 500 个关键词与独立 ASCII 扫描 oracle 完全一致', () => {
    const alphabet = [...'AaBbZz中文🚀🧭ÄäİıKkΣσςß .+*?^$()[]{}|/\\%_\n', '\0']
    let state = 0x434f4e47
    const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state }
    const units = Array.from({ length: 5000 }, () => alphabet[random() % alphabet.length]!), text = units.join('')
    for (let index = 0; index < 500; index++) {
      const start = random() % (units.length - 12), keyword = units.slice(start, start + 1 + random() % 12).join('')
      const owned = random() % (text.length + 1)
      expect(actual(text, keyword, owned)).toEqual(oracle(text, keyword, owned))
    }
  })
  it('拒绝空词，避免零长匹配产生无限迭代', () => {
    expect(() => createLiteralMatcher('')).toThrow('Invalid literal search keyword')
  })
})
