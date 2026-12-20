// @vitest-environment node
import { expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import DesktopReporter from '../e2e/desktop-reporter'

it('桌面报告只保留用例源文件名、行号、结果与统计，不输出错误、正文、本机路径或附件', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'desktop-summary-'))
  try {
    const file = path.join(dir, 'summary.json')
    const reporter = new DesktopReporter({ file })
    const spec = { location: { file: path.join(dir, 'reader-ui.spec.ts'), line: 42 }, title: '私密标题' }
    const result = { status: 'failed' as const,
      error: { message: '书籍内容', location: { ...spec.location, line: 73, column: 2 } }, attachments: [{ path: dir }] }
    reporter.onBegin()
    reporter.onTestEnd(spec, { status: 'passed' })
    reporter.onTestEnd(spec, result)
    reporter.onTestEnd({ location: { file: '个人文件.txt', line: 5 } }, { status: 'timedOut' })
    reporter.onEnd({ status: 'failed' })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      status: 'failed', total: 3, skipped: 0,
      failures: [{ file: 'reader-ui.spec.ts', line: 42, ordinal: 2, failedAt: 73, status: 'failed' },
        { file: 'unknown', line: 5, ordinal: 3, status: 'timedOut' }],
    })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
