/** Self-authored synthetic corpus; no personal or copyrighted book content. Lines are 1-based. */
export interface ExpectedChapter {
  readonly line: number
  readonly title: string
  readonly kind: 'chapter' | 'episode' | 'volume'
  readonly level: 0 | 1
  readonly parentLine: number | null
}
export interface ChapterCorpusCase {
  readonly id: string
  readonly lines: readonly string[]
  readonly expected: readonly ExpectedChapter[]
  readonly rejected?: readonly { readonly line: number; readonly reason: string }[]
}
export const CHAPTER_CORPUS: readonly ChapterCorpusCase[] = [
  { id: 'chinese-numbers', lines: ['第一章 初见', '这里是第一段正文。', '', '第十二章：远行', '这里是第二段正文。', '', '第一百零二章 归途', '最后一段正文。'],
    expected: [{ line: 1, title: '第一章 初见', kind: 'chapter', level: 0, parentLine: null },
      { line: 4, title: '第十二章：远行', kind: 'chapter', level: 0, parentLine: null },
      { line: 7, title: '第一百零二章 归途', kind: 'chapter', level: 0, parentLine: null }] },
  { id: 'arabic-spacing', lines: ['第1章 起点', '这一段没有额外空行。', '第 2 章 下一站', '正文继续。', '', '第１２章 终点', '正文结束。'],
    expected: [{ line: 1, title: '第1章 起点', kind: 'chapter', level: 0, parentLine: null },
      { line: 3, title: '第 2 章 下一站', kind: 'chapter', level: 0, parentLine: null },
      { line: 6, title: '第１２章 终点', kind: 'chapter', level: 0, parentLine: null }] },
  { id: 'episodes', lines: ['第 1 回　江湖', '清晨的街道。', '', '第十一回 再会', '傍晚的街道。'],
    expected: [{ line: 1, title: '第 1 回　江湖', kind: 'episode', level: 0, parentLine: null },
      { line: 4, title: '第十一回 再会', kind: 'episode', level: 0, parentLine: null }] },
  { id: 'english-digits', lines: ['Chapter 1: First Light', 'This is a self-authored paragraph.', 'CHAPTER 2 The Gate', 'Another paragraph follows.', '', 'chapter 10', 'The final paragraph.'],
    expected: [{ line: 1, title: 'Chapter 1: First Light', kind: 'chapter', level: 0, parentLine: null },
      { line: 3, title: 'CHAPTER 2 The Gate', kind: 'chapter', level: 0, parentLine: null },
      { line: 6, title: 'chapter 10', kind: 'chapter', level: 0, parentLine: null }] },
  { id: 'english-roman', lines: ['Chapter IV: The Bridge', 'An original short paragraph.', '', 'chapter ix Home', 'A closing paragraph.'],
    expected: [{ line: 1, title: 'Chapter IV: The Bridge', kind: 'chapter', level: 0, parentLine: null },
      { line: 4, title: 'chapter ix Home', kind: 'chapter', level: 0, parentLine: null }] },
  { id: 'volumes', lines: ['卷一 起点', '', '第一章 清晨', '正文之一。', '', '第二章 夜色', '正文之二。', '', '第二卷 转折', '', '第1章 新路', '正文之三。'],
    expected: [{ line: 1, title: '卷一 起点', kind: 'volume', level: 0, parentLine: null },
      { line: 3, title: '第一章 清晨', kind: 'chapter', level: 1, parentLine: 1 },
      { line: 6, title: '第二章 夜色', kind: 'chapter', level: 1, parentLine: 1 },
      { line: 9, title: '第二卷 转折', kind: 'volume', level: 0, parentLine: null },
      { line: 11, title: '第1章 新路', kind: 'chapter', level: 1, parentLine: 9 }] },
  { id: 'orphan-before-volume', lines: ['第一章 开场', '卷前正文。', '', '卷 2 远方', '', '第 1 回 相逢', '卷内正文。'],
    expected: [{ line: 1, title: '第一章 开场', kind: 'chapter', level: 0, parentLine: null },
      { line: 4, title: '卷 2 远方', kind: 'volume', level: 0, parentLine: null },
      { line: 6, title: '第 1 回 相逢', kind: 'episode', level: 1, parentLine: 4 }] },
  { id: 'compact-and-bare', lines: ['第一章初见', '没有标题分隔空格，但位于书首。', '', '第二章', '只有编号的短标题。'],
    expected: [{ line: 1, title: '第一章初见', kind: 'chapter', level: 0, parentLine: null },
      { line: 4, title: '第二章', kind: 'chapter', level: 0, parentLine: null }] },
  { id: 'question-title', lines: ['', '第十章 真的结束了吗？', '', '答案在后面的正文中。'],
    expected: [{ line: 2, title: '第十章 真的结束了吗？', kind: 'chapter', level: 0, parentLine: null }] },
  { id: 'unicode-indentation', lines: ['🚀🧭这是序言。', '　\t第一章 起点', '正文。', '', '\t第二章 远方  ', '后文。'],
    expected: [{ line: 2, title: '第一章 起点', kind: 'chapter', level: 0, parentLine: null },
      { line: 5, title: '第二章 远方', kind: 'chapter', level: 0, parentLine: null }] },
  { id: 'body-sentences', lines: ['这里在讨论一篇故事。', '第一章已经读过了', '现在继续阅读正文。', '第十二章写完以后，他走出了房间。',
    'Chapter 2 was the part he skipped.', '卷一提到的内容，需要明天再复习。', '她说：“第一章 初见”只是一个例子。', '他说第一章很短。', '前言：Chapter 1 是示例而不是标题。'],
    expected: [], rejected: [{ line: 2, reason: '正文语句，无标题分隔或空行支撑' }, { line: 4, reason: '正文叙述和句末标点' },
      { line: 5, reason: '英文完整正文句' }, { line: 6, reason: '卷号开头的正文句' }, { line: 7, reason: '引号内标题并非行首' },
      { line: 8, reason: '嵌入式引用' }, { line: 9, reason: '行内示例' }] },
  { id: 'invalid-numbering', lines: ['第章 空缺编号', '第一个人走进了房间。', 'Chapter zero', 'Chapter 0 Nothing', 'Chapter IIII Invalid', 'Chapter 12abc is not a heading', '2026 年的阅读记录'],
    expected: [], rejected: [{ line: 1, reason: '缺少编号' }, { line: 2, reason: '并非章回卷单位' }, { line: 3, reason: '非支持编号' },
      { line: 4, reason: '零编号' }, { line: 5, reason: '非规范罗马数字' }, { line: 6, reason: '英文编号未结束' }, { line: 7, reason: '普通年份' }] },
  { id: 'long-body-line', lines: ['第一章 ' + '这是一段很长的自建正文，'.repeat(30), 'Chapter 1 ' + 'This is a long original body sentence. '.repeat(20)],
    expected: [], rejected: [{ line: 1, reason: '超长正文不是目录标题' }, { line: 2, reason: '超长英文正文不是目录标题' }] },
  { id: 'no-headings', lines: ['自建样本的普通第一段。', '另一段文字里提到了卷一和 Chapter 1。', '结尾。'], expected: [] },
  { id: 'blank-only', lines: ['', '　', '\t', ''], expected: [] },
  { id: 'empty', lines: [], expected: [] },
]
