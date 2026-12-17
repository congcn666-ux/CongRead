// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { BroadcastChannel } from 'node:worker_threads'
import { build } from 'vite'
import { beforeAll, describe, expect, it } from 'vitest'
import { relocateEncodingAnchors } from '../../src/main/services/encoding-relocation'
import { runEncodingWorker } from '../../src/main/services/encoding-worker'
import type { EncodingAnchor } from '../../src/shared/encoding'
import { createTxtLocator } from '../../src/shared/locator'
import workerConfig from '../../vite.encoding-worker.config'

const outDir = path.resolve('.vite/test-encoding-worker')
const workerFile = path.join(outDir, 'encoding-worker.js')

beforeAll(async () => {
  await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      ...workerConfig.build,
      ssr: path.resolve('src/main/services/encoding-worker-entry.ts'),
      outDir,
      emptyOutDir: true,
      rollupOptions: { output: { format: 'cjs', entryFileNames: 'encoding-worker.js' } },
    },
  })
}, 30_000)

describe('F08-06 编码定位工作线程', () => {
  it('构建产物在独立线程返回完整迁移结果', async () => {
    const before = '卷首：第一节。正文有唯一的引用😀。结尾。'
    const after = '新卷首：第一节。正文有唯一的引用😀。结尾。'
    const exact = '唯一的引用😀'
    const anchors: readonly EncodingAnchor[] = [{
      id: 'bookmark', kind: 'bookmark', orphaned: false,
      start: createTxtLocator(before.indexOf(exact), before.length, { exact }), end: null,
    }]
    const result = await runEncodingWorker(workerFile, before, after, anchors, new AbortController().signal)
    expect(result).toEqual(relocateEncodingAnchors(before, after, anchors))
    expect(result).toMatchObject([{ id: 'bookmark', status: 'found', start: after.indexOf(exact) }])
  })

  it('启动后取消正在运行的线程，且取消后可再次运行', async () => {
    const script = path.join(outDir, 'pending.cjs')
    await writeFile(script, `
      const { BroadcastChannel, workerData } = require('node:worker_threads')
      const channel = new BroadcastChannel(workerData.before)
      channel.postMessage('ready')
      setInterval(() => {}, 1000)
    `)
    const controller = new AbortController()
    const channel = new BroadcastChannel(randomUUID())
    channel.onmessage = () => controller.abort()
    try {
      await expect(runEncodingWorker(script, channel.name, '', [], controller.signal))
        .rejects.toMatchObject({ code: 'CANCELLED' })
    } finally {
      controller.abort()
      channel.close()
    }
    await expect(runEncodingWorker(workerFile, '', '', [], new AbortController().signal)).resolves.toEqual([])
  })

  it('提前取消和缺少入口返回对应的业务错误', async () => {
    const missing = path.join(outDir, 'missing.cjs')
    await expect(runEncodingWorker(missing, '', '', [], AbortSignal.abort()))
      .rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(runEncodingWorker(missing, '', '', [], new AbortController().signal))
      .rejects.toMatchObject({ code: 'STORAGE_FAILED' })
  })
})
