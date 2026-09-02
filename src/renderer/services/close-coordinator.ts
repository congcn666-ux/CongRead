let flushBeforeClose: () => Promise<void> = async () => undefined

export function setCloseFlush(callback: () => Promise<void>): () => void {
  flushBeforeClose = callback
  return () => {
    if (flushBeforeClose === callback) flushBeforeClose = async () => undefined
  }
}

export function runCloseFlush(): Promise<void> {
  return flushBeforeClose()
}
