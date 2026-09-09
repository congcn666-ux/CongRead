import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents, type WebFrameMain } from 'electron'
import { copyTaskSnapshot, type TaskSnapshot } from '../../shared/domain'
import { V1_IPC_CHANNELS, type TaskCancelResponse, type TaskSnapshotsEvent } from '../../shared/ipc'
import { isTaskSnapshotsEvent, isTaskSubscriptionRequest, validateV1IpcRequest } from '../../shared/validation'
import type { TaskCoordinator } from '../services/tasks/coordinator'
import { assertTrustedSender } from './trusted-sender'

export interface TaskIpcOptions {
  readonly throttleMs?: number
  readonly now?: () => number
}

interface Subscription {
  readonly key: string
  readonly id: string
  readonly frame: WebFrameMain
  readonly contents: WebContents
  lastSent: readonly TaskSnapshot[] | null
  lastSentAt: number
  pending: readonly TaskSnapshot[] | null
  timer: ReturnType<typeof setTimeout> | null
}

interface ContentsLifecycle {
  readonly keys: Set<string>
  readonly destroyed: () => void
  readonly gone: () => void
  readonly navigating: () => void
}

let taskIpcRegistered = false
const frameIds = new WeakMap<object, number>()
let nextFrameId = 1

function frameKey(contents: WebContents, frame: WebFrameMain): string {
  let id = frameIds.get(frame)
  if (id === undefined) { id = nextFrameId++; frameIds.set(frame, id) }
  return `${contents.id}:${id}`
}

function immediateChange(previous: readonly TaskSnapshot[] | null, next: readonly TaskSnapshot[]): boolean {
  if (previous === null || previous.length !== next.length) return true
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index], after = next[index]
    if (!before || before.id !== after.id || before.type !== after.type || before.state !== after.state ||
      before.phase !== after.phase || before.canCancel !== after.canCancel || before.errorCode !== after.errorCode ||
      before.startedAt !== after.startedAt || before.finishedAt !== after.finishedAt) return true
  }
  return false
}

export function registerTaskIpc(coordinator: Pick<TaskCoordinator, 'cancel' | 'get' | 'list' | 'subscribe'>,
  options: TaskIpcOptions = {}): () => void {
  if (taskIpcRegistered) throw new Error('Task IPC already registered')
  const throttleMs = options.throttleMs ?? 100
  if (!Number.isSafeInteger(throttleMs) || throttleMs < 100 ||
    (options.now !== undefined && typeof options.now !== 'function')) throw new Error('Invalid task IPC options')
  taskIpcRegistered = true
  const now = options.now ?? Date.now
  const subscriptions = new Map<string, Subscription>()
  const lifecycles = new Map<WebContents, ContentsLifecycle>()
  let disposed = false

  const detachLifecycle = (contents: WebContents): void => {
    const lifecycle = lifecycles.get(contents)
    if (!lifecycle || lifecycle.keys.size !== 0) return
    try {
      contents.removeListener('destroyed', lifecycle.destroyed)
      contents.removeListener('render-process-gone', lifecycle.gone)
      contents.removeListener('did-start-navigation', lifecycle.navigating)
    } catch { /* A destroyed WebContents is already detached by Electron. */ }
    lifecycles.delete(contents)
  }

  const removeSubscription = (key: string): void => {
    const subscription = subscriptions.get(key)
    if (!subscription) return
    subscriptions.delete(key)
    if (subscription.timer !== null) clearTimeout(subscription.timer)
    subscription.timer = null; subscription.pending = null
    const lifecycle = lifecycles.get(subscription.contents)
    lifecycle?.keys.delete(key)
    detachLifecycle(subscription.contents)
  }

  const removeContentsSubscriptions = (contents: WebContents): void => {
    const lifecycle = lifecycles.get(contents)
    if (!lifecycle) return
    for (const key of [...lifecycle.keys]) removeSubscription(key)
  }

  const attachLifecycle = (contents: WebContents, key: string): void => {
    let lifecycle = lifecycles.get(contents)
    if (!lifecycle) {
      lifecycle = {
        keys: new Set(),
        destroyed: () => removeContentsSubscriptions(contents),
        gone: () => removeContentsSubscriptions(contents),
        navigating: () => removeContentsSubscriptions(contents),
      }
      lifecycles.set(contents, lifecycle)
      contents.on('destroyed', lifecycle.destroyed)
      contents.on('render-process-gone', lifecycle.gone)
      contents.on('did-start-navigation', lifecycle.navigating)
    }
    lifecycle.keys.add(key)
  }

  const sendNow = (subscription: Subscription, snapshots: readonly TaskSnapshot[]): void => {
    if (!subscriptions.has(subscription.key)) return
    if (subscription.timer !== null) clearTimeout(subscription.timer)
    subscription.timer = null; subscription.pending = null
    const event: TaskSnapshotsEvent = Object.freeze({
      schemaVersion: 1,
      subscriptionId: subscription.id,
      snapshots: Object.freeze(snapshots.map((snapshot) => copyTaskSnapshot(snapshot))),
    })
    if (!isTaskSnapshotsEvent(event)) { removeSubscription(subscription.key); return }
    try {
      if (subscription.frame.isDestroyed()) throw new Error('Frame unavailable')
      subscription.frame.send(V1_IPC_CHANNELS.tasks.snapshots, event)
      subscription.lastSent = event.snapshots
      subscription.lastSentAt = now()
    } catch {
      removeSubscription(subscription.key)
    }
  }

  const publish = (subscription: Subscription, snapshots: readonly TaskSnapshot[]): void => {
    if (immediateChange(subscription.lastSent, snapshots)) {
      sendNow(subscription, snapshots)
      return
    }
    subscription.pending = snapshots
    if (subscription.timer !== null) return
    const delay = Math.max(0, throttleMs - (now() - subscription.lastSentAt))
    subscription.timer = setTimeout(() => {
      subscription.timer = null
      const pending = subscription.pending
      subscription.pending = null
      if (pending !== null) sendNow(subscription, pending)
    }, delay)
  }

  const subscribeHandler = (event: IpcMainEvent, request: unknown): void => {
    try { assertTrustedSender(event) } catch { return }
    let subscriptionId: string
    try {
      if (!isTaskSubscriptionRequest(request)) return
      subscriptionId = request.subscriptionId
    } catch {
      return
    }
    if (!event.senderFrame) return
    const key = frameKey(event.sender, event.senderFrame)
    removeSubscription(key)
    const subscription: Subscription = { key, id: subscriptionId, frame: event.senderFrame,
      contents: event.sender, lastSent: null, lastSentAt: 0, pending: null, timer: null }
    subscriptions.set(key, subscription)
    attachLifecycle(event.sender, key)
    sendNow(subscription, coordinator.list())
  }

  const unsubscribeHandler = (event: IpcMainEvent, request: unknown): void => {
    try { assertTrustedSender(event) } catch { return }
    let subscriptionId: string
    try {
      if (!isTaskSubscriptionRequest(request)) return
      subscriptionId = request.subscriptionId
    } catch {
      return
    }
    if (!event.senderFrame) return
    const key = frameKey(event.sender, event.senderFrame)
    if (subscriptions.get(key)?.id === subscriptionId) removeSubscription(key)
  }

  const cancelHandler = (event: IpcMainInvokeEvent, request: unknown): TaskCancelResponse => {
    assertTrustedSender(event)
    let taskId: string
    try {
      if (!validateV1IpcRequest(V1_IPC_CHANNELS.tasks.cancel, request)) {
        return { ok: false, error: { code: 'INVALID_REQUEST', message: '任务取消请求无效。' } }
      }
      taskId = (request as { taskId: string }).taskId
    } catch {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: '任务取消请求无效。' } }
    }
    try {
      if (coordinator.get(taskId) === null) {
        return { ok: false, error: { code: 'NOT_FOUND', message: '任务不存在。' } }
      }
      if (!coordinator.cancel(taskId)) {
        return { ok: false, error: { code: 'CONFLICT', message: '任务当前不可取消。' } }
      }
    } catch {
      return { ok: false, error: { code: 'INTERNAL_ERROR', message: '任务取消失败。' } }
    }
    return { ok: true, value: { accepted: true } }
  }

  let unsubscribeCoordinator = (): void => undefined
  let cancelRegistered = false
  let subscribeRegistered = false
  let unsubscribeRegistered = false
  try {
    ipcMain.handle(V1_IPC_CHANNELS.tasks.cancel, cancelHandler)
    cancelRegistered = true
    ipcMain.on(V1_IPC_CHANNELS.tasks.subscribe, subscribeHandler)
    subscribeRegistered = true
    ipcMain.on(V1_IPC_CHANNELS.tasks.unsubscribe, unsubscribeHandler)
    unsubscribeRegistered = true
    unsubscribeCoordinator = coordinator.subscribe((snapshots) => {
      for (const subscription of [...subscriptions.values()]) publish(subscription, snapshots)
    })
  } catch (error) {
    if (cancelRegistered) ipcMain.removeHandler(V1_IPC_CHANNELS.tasks.cancel)
    if (subscribeRegistered) ipcMain.removeListener(V1_IPC_CHANNELS.tasks.subscribe, subscribeHandler)
    if (unsubscribeRegistered) ipcMain.removeListener(V1_IPC_CHANNELS.tasks.unsubscribe, unsubscribeHandler)
    taskIpcRegistered = false
    throw error
  }

  return () => {
    if (disposed) return
    disposed = true
    unsubscribeCoordinator()
    for (const key of [...subscriptions.keys()]) removeSubscription(key)
    ipcMain.removeHandler(V1_IPC_CHANNELS.tasks.cancel)
    ipcMain.removeListener(V1_IPC_CHANNELS.tasks.subscribe, subscribeHandler)
    ipcMain.removeListener(V1_IPC_CHANNELS.tasks.unsubscribe, unsubscribeHandler)
    taskIpcRegistered = false
  }
}
