import { useCallback, useEffect, useRef, useState } from 'react'
import { copyTaskSnapshot, type TaskSnapshot } from '../../../shared/domain'
import type { CongReadV1Api } from '../../../shared/ipc'

type TaskApi = CongReadV1Api['tasks']

export interface TaskStatusState {
  readonly snapshots: readonly TaskSnapshot[]
  readonly cancellingIds: ReadonlySet<string>
  readonly cancelErrors: ReadonlyMap<string, string>
  readonly subscriptionError: string | null
  readonly cancel: (taskId: string) => Promise<void>
}

const CANCEL_ERROR_COPY = Object.freeze({
  NOT_FOUND: '任务已经结束或不存在。',
  CONFLICT: '任务状态已变化，当前无法取消。',
  PERMISSION_DENIED: '当前没有权限取消此任务。',
  STORAGE_FAILED: '暂时无法保存取消状态，请稍后重试。',
  INTERNAL_ERROR: '取消任务失败，请稍后重试。',
} as const)

function safeCancelMessage(code: string): string {
  return CANCEL_ERROR_COPY[code as keyof typeof CANCEL_ERROR_COPY] ?? '取消任务失败，请稍后重试。'
}

export function useTaskStatus(taskApi: TaskApi = window.congRead.tasks): TaskStatusState {
  const [snapshots, setSnapshots] = useState<readonly TaskSnapshot[]>(Object.freeze([]))
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [cancelErrors, setCancelErrors] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [subscriptionError, setSubscriptionError] = useState<string | null>(null)
  const snapshotsRef = useRef(snapshots)
  const pendingRef = useRef(new Map<string, symbol>())
  const mountedRef = useRef(false)
  const subscriptionGenerationRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    const generation = ++subscriptionGenerationRef.current
    let subscribed = true
    let unsubscribe = (): void => undefined
    try {
      unsubscribe = taskApi.subscribe((incoming) => {
        if (!subscribed || generation !== subscriptionGenerationRef.current || !Array.isArray(incoming)) return
        let next: readonly TaskSnapshot[]
        try {
          next = Object.freeze(incoming.map((snapshot) => copyTaskSnapshot(snapshot)))
        } catch {
          return
        }
        snapshotsRef.current = next
        for (const snapshot of next) {
          if (!snapshot.canCancel) pendingRef.current.delete(snapshot.id)
        }
        setSnapshots(next)
        setCancellingIds(new Set(pendingRef.current.keys()))
        setCancelErrors((previous) => {
          const nextErrors = new Map(previous)
          for (const snapshot of next) if (!snapshot.canCancel) nextErrors.delete(snapshot.id)
          return nextErrors
        })
        setSubscriptionError(null)
      })
    } catch {
      subscribed = false
      unsubscribe = () => undefined
      setSubscriptionError('无法获取后台任务状态，请稍后重试。')
    }
    return () => {
      subscribed = false
      if (subscriptionGenerationRef.current === generation) subscriptionGenerationRef.current += 1
      mountedRef.current = false
      try { unsubscribe() } catch { /* Preload cleanup failures cannot escape React unmount. */ }
    }
  }, [taskApi])

  const cancel = useCallback(async (taskId: string): Promise<void> => {
    const current = snapshotsRef.current.find((snapshot) => snapshot.id === taskId)
    if (!current?.canCancel || pendingRef.current.has(taskId)) return
    const requestSnapshotUpdatedAt = current.updatedAt
    const token = Symbol(taskId)
    pendingRef.current.set(taskId, token)
    if (mountedRef.current) {
      setCancellingIds(new Set(pendingRef.current.keys()))
      setCancelErrors((previous) => {
        const next = new Map(previous); next.delete(taskId); return next
      })
    }
    let failure: string | null = null
    let accepted = false
    try {
      const result = await taskApi.cancel({ taskId })
      if (result.ok) accepted = true
      else failure = safeCancelMessage(result.error.code)
    } catch {
      failure = '取消任务失败，请稍后重试。'
    } finally {
      const ownsPending = pendingRef.current.get(taskId) === token
      if (ownsPending && !accepted) pendingRef.current.delete(taskId)
      const latest = snapshotsRef.current.find((snapshot) => snapshot.id === taskId)
      const responseStillCurrent = ownsPending && latest?.canCancel === true &&
        latest.updatedAt === requestSnapshotUpdatedAt
      if (mountedRef.current && ownsPending) {
        setCancellingIds(new Set(pendingRef.current.keys()))
        if (failure !== null && responseStillCurrent) {
          const safeFailure = failure
          setCancelErrors((previous) => new Map(previous).set(taskId, safeFailure))
        }
      }
    }
  }, [taskApi])

  return { snapshots, cancellingIds, cancelErrors, subscriptionError, cancel }
}
