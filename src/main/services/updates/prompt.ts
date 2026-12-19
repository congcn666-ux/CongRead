import { AppError } from '../errors'
import {
  isUpdateRelease,
  type UpdateCheckResult,
  type UpdateDownloadStatus,
  type UpdateErrorCode,
  type UpdatePromptSnapshot,
  type UpdateRelease,
} from '../../../shared/updates'
import type { UpdateDownloadOutcome, UpdatePackagePlan } from './download'

export type UpdatePromptAction = 'confirm' | 'cancel' | 'install'

const IDLE: UpdateDownloadStatus = Object.freeze({
  phase: 'idle', receivedBytes: 0, totalBytes: null, error: null,
})

function copyRelease(release: UpdateRelease): UpdateRelease {
  return Object.freeze({ version: release.version, summary: release.summary, bytes: release.bytes })
}

export function createUpdatePrompt(
  download?: (plan: UpdatePackagePlan, signal: AbortSignal, onProgress?: (received: number) => void) => Promise<UpdateDownloadOutcome>,
  prepareInstall?: (signal: AbortSignal) => Promise<string>,
) {
  let revision = 0
  let consented = false
  let release: UpdateRelease | null = null
  let plan: UpdatePackagePlan | null = null
  let status: UpdateDownloadStatus = IDLE
  let operation = 0
  let settling = false
  let snapshotPath: string | null = null
  let controller: AbortController | null = null
  const listeners = new Set<(snapshot: UpdatePromptSnapshot) => void>()

  function snapshot(): UpdatePromptSnapshot {
    return Object.freeze({
      revision,
      consented,
      release: release && copyRelease(release),
      status: Object.freeze({ ...status }),
    })
  }

  function publish(next: {
    consented: boolean
    release: UpdateRelease | null
    status: UpdateDownloadStatus
  }): UpdatePromptSnapshot {
    revision += 1
    consented = next.consented
    release = next.release
    status = next.status
    const current = snapshot()
    for (const listener of [...listeners]) {
      try { listener(current) } catch { /* 单个订阅失败不影响提示状态。 */ }
    }
    return current
  }

  return Object.freeze({
    snapshot,
    installSnapshot: () => snapshotPath,
    subscribe(listener: (snapshot: UpdatePromptSnapshot) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    offer(check: UpdateCheckResult, nextPlan: UpdatePackagePlan | null = null): UpdatePromptSnapshot {
      if (status.phase === 'downloading' || status.phase === 'awaiting-install' || status.phase === 'installing') return snapshot()
      if (check.state !== 'available' || !isUpdateRelease(check.release)) return snapshot()
      const accepted = nextPlan && nextPlan.version === check.release.version && nextPlan.bytes === check.release.bytes
        ? nextPlan : null
      plan = accepted
      return publish({
        consented: false,
        release: copyRelease(check.release),
        status: { phase: 'awaiting-download', receivedBytes: 0, totalBytes: check.release.bytes, error: null },
      })
    },
    async decide(action: UpdatePromptAction): Promise<UpdatePromptSnapshot> {
      if (action === 'install') {
        if (settling) throw new AppError('INVALID_REQUEST', '正在保存书库快照，当前版本尚未替换。')
        if (status.phase !== 'awaiting-install' || !consented || !release || !plan || !prepareInstall) {
          throw new AppError('INVALID_REQUEST', '当前没有已校验、可以安装的更新。')
        }
        settling = true
        const active = new AbortController()
        try {
          const saved = await prepareInstall(active.signal)
          if (!saved || status.phase !== 'awaiting-install' || !release) {
            throw new AppError('STORAGE_FAILED', '更新前的书库快照无法读取，已保留当前版本。')
          }
          snapshotPath = saved
          return publish({
            consented: true,
            release,
            status: { phase: 'installing', receivedBytes: release.bytes, totalBytes: release.bytes, error: null },
          })
        } finally {
          settling = false
        }
      }
      if (action === 'cancel' && status.phase === 'downloading') {
        operation += 1
        controller?.abort()
        controller = null
        plan = null
        const totalBytes = status.totalBytes
        return publish({
          consented: false,
          release: null,
          status: { phase: 'cancelled', receivedBytes: 0, totalBytes, error: 'CANCELLED' },
        })
      }
      if (status.phase !== 'awaiting-download' || !release) {
        throw new AppError('INVALID_REQUEST', '当前没有等待确认的更新。')
      }
      if (action === 'confirm') {
        if (!plan || !download) {
          if (consented) return snapshot()
          return publish({
            consented: true,
            release,
            status: { phase: 'awaiting-download', receivedBytes: 0, totalBytes: release.bytes, error: null },
          })
        }
        const token = ++operation
        const currentPlan = plan
        const currentRelease = release
        controller = new AbortController()
        const active = controller
        publish({
          consented: true,
          release: currentRelease,
          status: { phase: 'downloading', receivedBytes: 0, totalBytes: currentRelease.bytes, error: null },
        })
        const step = Math.max(1, Math.floor(currentRelease.bytes / 20))
        let reported = 0
        const outcome = await download(currentPlan, active.signal, (received) => {
          if (token !== operation || received < 0 || received >= currentRelease.bytes || (received !== 0 && received - reported < step)) return
          reported = received
          publish({
            consented: true,
            release: currentRelease,
            status: { phase: 'downloading', receivedBytes: received, totalBytes: currentRelease.bytes, error: null },
          })
        }).catch((): UpdateDownloadOutcome => ({
          ok: false, error: active.signal.aborted ? 'CANCELLED' : 'OFFLINE',
        }))
        if (token !== operation) return snapshot()
        if (!outcome.ok) {
          const error: UpdateErrorCode = outcome.error
          if (error === 'CANCELLED') {
            return publish({
              consented: false, release: null,
              status: { phase: 'cancelled', receivedBytes: 0, totalBytes: currentRelease.bytes, error: 'CANCELLED' },
            })
          }
          return publish({
            consented: false, release: null,
            status: { phase: 'failed', receivedBytes: 0, totalBytes: currentRelease.bytes, error },
          })
        }
        return publish({
          consented: true,
          release: currentRelease,
          status: { phase: 'awaiting-install', receivedBytes: currentRelease.bytes, totalBytes: currentRelease.bytes, error: null },
        })
      }
      if (action !== 'cancel') throw new AppError('INVALID_REQUEST', '更新确认请求无效。')
      const totalBytes = release.bytes
      plan = null
      return publish({
        consented: false,
        release: null,
        status: { phase: 'cancelled', receivedBytes: 0, totalBytes, error: 'CANCELLED' },
      })
    },
  })
}

export type UpdatePrompt = ReturnType<typeof createUpdatePrompt>
