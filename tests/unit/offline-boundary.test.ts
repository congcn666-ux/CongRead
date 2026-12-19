// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const sourceRoot = path.resolve(__dirname, '../../src')
const networkApi = /\bfetch\(|\bnet\.request\b|\bhttps?\.(?:request|get)\(|from ['"](?:node:)?https?['"]|\bnew WebSocket\(|\bXMLHttpRequest\b|\bEventSource\(|\bsendBeacon\(/
const updateServices = path.join('main', 'services', 'updates')

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.')) return []
    const filename = path.join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(filename)
    return /\.(?:ts|tsx|mts|cts)$/.test(entry.name) ? [filename] : []
  })
}

describe('断网边界', () => {
  it('只有自动更新服务调用网络接口，阅读与管理功能不依赖联网', () => {
    const callers = sourceFiles(sourceRoot)
      .filter(filename => networkApi.test(readFileSync(filename, 'utf8')))
      .map(filename => path.relative(sourceRoot, filename))
    expect(callers.length).toBeGreaterThan(0)
    expect(callers.filter(filename => path.dirname(filename) !== updateServices)).toEqual([])
  })

  it('渲染页内容安全策略只允许本地连接', () => {
    const html = readFileSync(path.join(sourceRoot, 'renderer', 'index.html'), 'utf8')
    const policy = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1] ?? ''
    const connect = policy.split(';').map(part => part.trim()).find(part => part.startsWith('connect-src')) ?? ''
    expect(connect).not.toBe('')
    expect(connect.split(/\s+/).slice(1).every(source =>
      source === "'self'" || /^(?:ws|http):\/\/(?:localhost|127\.0\.0\.1):\*$/.test(source))).toBe(true)
  })
})
