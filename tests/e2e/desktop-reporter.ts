import { writeFileSync } from 'node:fs'
import path from 'node:path'
import type { FullResult, Reporter, TestResult } from '@playwright/test/reporter'

// Never serialize Playwright objects: they can contain text, traces and absolute paths.
export default class DesktopReporter implements Reporter {
  private total = 0
  private skipped = 0
  private failures: { file: string; line: number; ordinal: number; failedAt?: number; status: TestResult['status'] }[] = []

  constructor(private readonly options: { file: string }) {}

  printsToStdio() { return true }

  onBegin() { this.save('running') }

  onTestEnd(test: { location: { file: string; line: number } }, result: Pick<TestResult, 'status' | 'error'>) {
    this.total++
    if (result.status === 'skipped') this.skipped++
    else if (result.status !== 'passed') {
      const file = path.basename(test.location.file)
      const location = result.error?.location
      const failedAt = location?.file === test.location.file ? location.line : undefined
      this.failures.push({ file: /^[a-z0-9-]+\.spec\.ts$/.test(file) ? file : 'unknown',
        line: test.location.line, ordinal: this.total, failedAt, status: result.status })
      this.save('running')
    }
  }

  onEnd(result: Pick<FullResult, 'status'>) {
    this.save(result.status)
    console.log(`Desktop: ${result.status}, ${this.total} tests, ${this.skipped} skipped`)
  }

  private save(status: FullResult['status'] | 'running') {
    writeFileSync(this.options.file, JSON.stringify({
      status, total: this.total, skipped: this.skipped, failures: this.failures,
    }, null, 2))
  }
}
