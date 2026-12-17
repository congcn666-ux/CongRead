/** Only a native drop inside the shelf grants a one-shot selection. */
export function createDropBridge(pathForFile: (file: File) => string) {
  let pending: string[] | undefined
  function subscribe(listener: (count: number) => void) {
    const handle = (event: DragEvent) => {
      if (!event.isTrusted || !(event.target instanceof Element) || !event.target.closest('.library-page')) return
      event.preventDefault()
      const files = Array.from(event.dataTransfer?.files ?? [])
      pending = files.map(pathForFile).filter(Boolean)
      try { listener(pending.length) } finally { pending = undefined }
    }
    window.addEventListener('drop', handle, true)
    return () => window.removeEventListener('drop', handle, true)
  }
  function consume() {
    const selection = pending
    pending = undefined
    return selection
  }
  return { subscribe, consume }
}
