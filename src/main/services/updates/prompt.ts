import { AppError } from '../errors'
import {
  isUpdateRelease,
  type UpdateCheckResult,
  type UpdateDownloadStatus,
  type UpdatePromptSnapshot,
  type UpdateRelease,
} from '../../../shared/updates'

export type UpdatePromptAction = 'confirm' | 'cancel'

const IDLE: UpdateDownloadStatus = Object.freeze({
  phase: 'idle', receivedBytes: 0, totalBytes: null, error: null,
})

function copyRelease(release: UpdateRelease): UpdateRelease {
  return Object.freeze({ version: release.version, summary: release.summary, bytes: release.bytes })
}

export function createUpdatePrompt() {
  let revision = 0
  let consented = false
  let release: UpdateRelease | null = null
  let status: UpdateDownloadStatus = IDLE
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
    subscribe(listener: (snapshot: UpdatePromptSnapshot) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    offer(check: UpdateCheckResult): UpdatePromptSnapshot {
      if (check.state !== 'available' || !isUpdateRelease(check.release)) return snapshot()
      return publish({
        consented: false,
        release: copyRelease(check.release),
        status: { phase: 'awaiting-download', receivedBytes: 0, totalBytes: check.release.bytes, error: null },
      })
    },
    decide(action: UpdatePromptAction): UpdatePromptSnapshot {
      if (status.phase !== 'awaiting-download' || !release) {
        throw new AppError('INVALID_REQUEST', '当前没有等待确认的更新。')
      }
      if (action === 'confirm') {
        if (consented) return snapshot()
        return publish({
          consented: true,
          release,
          status: { phase: 'awaiting-download', receivedBytes: 0, totalBytes: release.bytes, error: null },
        })
      }
      if (action !== 'cancel') throw new AppError('INVALID_REQUEST', '更新确认请求无效。')
      const totalBytes = release.bytes
      return publish({
        consented: false,
        release: null,
        status: { phase: 'cancelled', receivedBytes: 0, totalBytes, error: 'CANCELLED' },
      })
    },
  })
}

export type UpdatePrompt = ReturnType<typeof createUpdatePrompt>
