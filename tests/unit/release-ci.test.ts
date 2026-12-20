// @vitest-environment node
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8').replaceAll('\r\n', '\n')

it('只在发布前显式启动完整 CI，普通推送和 PR 不触发', () => {
  expect(workflow.match(/^on:\n([\s\S]*?)^jobs:/m)?.[1]?.trim()).toBe('workflow_dispatch:')
})

it('完整 CI 只运行一遍桌面套件，保留构建、成品检查及性能记录校验', () => {
  expect(workflow.match(/npm run test:e2e\b/g)).toHaveLength(1)
  expect(workflow).not.toMatch(/test:desktop-smoke|playwright test/)
  for (const command of ['npm ci', 'npm run typecheck', 'npm test', 'npm run test:docs',
    'npm run test:gitignore', 'npm run test:zip-smoke', 'npm run test:installer-smoke',
    'npm run test:search-benchmark:check']) {
    expect(workflow).toContain(command)
  }
})
