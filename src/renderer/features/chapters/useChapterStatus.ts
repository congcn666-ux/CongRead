import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChapterStatus } from '../../../shared/chapters/contracts'

const UPDATE_DELAY_MS = 150
interface Cancellation { readonly id: string; readonly updatedAt: string }
interface CancelError { readonly id: string; readonly message: string }

/** The task stream has no book association: only status may select this book's task. */
export function useChapterStatus(bookId: string) {
  const [status, setStatus] = useState<ChapterStatus | null>(null)
  const [owner, setOwner] = useState(bookId)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [subscriptionError, setSubscriptionError] = useState<string | null>(null)
  const [checkVersion, setCheckVersion] = useState(0)
  const [pending, setPending] = useState<Cancellation | null>(null)
  const [cancelError, setCancelError] = useState<CancelError | null>(null)
  const controls = useRef<{ refresh(): void; cancel(): Promise<void> } | null>(null)

  useEffect(() => {
    let active = true, running = false, dirty = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let latest: ChapterStatus | null = null
    let cancellation: Cancellation | null = null
    let taskFingerprint: string | null = null
    let requestGeneration = 0
    setOwner(bookId); setStatus(null); setLoading(true); setError(null); setSubscriptionError(null)
    setPending(null); setCancelError(null)

    const request = (immediate = false) => {
      if (immediate) ++requestGeneration
      dirty = true
      if (!active || running) return
      if (immediate && timer !== null) { clearTimeout(timer); timer = null }
      if (timer !== null) return
      if (immediate) void run()
      else timer = setTimeout(() => { timer = null; void run() }, UPDATE_DELAY_MS)
    }
    const run = async () => {
      if (!active || running) return
      running = true; dirty = false
      const generation = requestGeneration
      try {
        const response = await window.congRead.chapters.status({ schemaVersion: 1, bookId })
        if (!active || generation !== requestGeneration) return
        if (!response.ok) { setError(response.error.message); return }
        latest = response.value
        if (cancellation && (latest.task?.id !== cancellation.id || !latest.task.canCancel)) {
          cancellation = null; setPending(null)
        }
        setStatus(latest); setError(null); setCheckVersion((version) => version + 1)
      } catch { if (active && generation === requestGeneration) setError('无法加载目录，请重试。') }
      finally {
        running = false
        if (active) { setLoading(false); if (dirty) request() }
      }
    }
    const cancel = async () => {
      const task = latest?.task
      if (!active || !task?.canCancel || cancellation !== null) return
      const token = { id: task.id, updatedAt: task.updatedAt }
      cancellation = token; setPending(token); setCancelError(null)
      let failure: string | null = null
      try {
        const response = await window.congRead.tasks.cancel({ taskId: task.id })
        if (!response.ok) failure = response.error.code === 'CONFLICT'
          ? '任务状态已变化，当前无法取消。' : response.error.code === 'NOT_FOUND'
            ? '任务已经结束或不存在。' : '取消章节分析失败，请稍后重试。'
      } catch { failure = '取消章节分析失败，请稍后重试。' }
      if (!active || cancellation !== token) return
      if (failure !== null) {
        cancellation = null; setPending(null)
        if (latest?.task?.id === token.id && latest.task.canCancel) {
          setCancelError({ id: token.id, message: failure })
        }
      }
      // Accepted is not cancelled. Keep the control disabled until authoritative confirmation.
      request(true)
    }
    controls.current = { refresh: () => request(true), cancel }
    let unsubscribe = () => undefined as void
    try {
      unsubscribe = window.congRead.tasks.subscribe((snapshots) => {
        if (!active) return
        const fingerprint = JSON.stringify(snapshots.filter((task) => task.type === 'analyze')
          .map((task) => [task.id, task.updatedAt, task.state, task.phase,
            task.completedUnits, task.totalUnits, task.canCancel]))
        if (fingerprint === taskFingerprint) return
        taskFingerprint = fingerprint
        request()
      })
    } catch { setSubscriptionError('无法获取后台任务更新，可手动重新加载目录。') }
    request(true)
    return () => {
      active = false; controls.current = null
      if (timer !== null) clearTimeout(timer)
      try { unsubscribe() } catch { /* Cleanup must not interrupt closing the reader. */ }
    }
  }, [bookId])

  const refresh = useCallback(() => controls.current?.refresh(), [])
  const cancel = useCallback(async () => { await controls.current?.cancel() }, [])
  const ownedStatus = owner === bookId ? status : null
  const task = ownedStatus?.task
  return { status: ownedStatus, loading, error, subscriptionError, checkVersion, refresh, cancel,
    cancelling: pending !== null && pending.id === task?.id,
    cancelError: cancelError && cancelError.id === task?.id && task.canCancel ? cancelError.message : null }
}
