const listeners = new Set<() => void>()

export function showPendingUpdate(): void {
  for (const listener of listeners) listener()
}

export function onShowPendingUpdate(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
