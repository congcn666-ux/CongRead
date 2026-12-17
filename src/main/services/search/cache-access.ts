import path from 'node:path'
import { AppError } from '../errors'

interface Access {
  readers: number
  writing: boolean
  readonly waiting: Set<() => void>
}

function cancelled(): AppError { return new AppError('CANCELLED', '索引任务已取消。') }

/** Main-process leases. A queued writer closes admission to new readers of just this file. */
class CacheAccess {
  private readonly files = new Map<string, Access>()

  private access(filename: string) {
    const absolute = path.resolve(filename)
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute
    let state = this.files.get(key)
    if (!state) {
      state = { readers: 0, writing: false, waiting: new Set() }
      this.files.set(key, state)
    }
    return { key, state }
  }

  private advance(key: string, state: Access): void {
    if (state.readers || state.writing) return
    const next = state.waiting.values().next().value
    if (!next) { this.files.delete(key); return }
    state.waiting.delete(next)
    state.writing = true
    next()
  }

  tryRead(filename: string): (() => void) | null {
    const { key, state } = this.access(filename)
    if (state.writing || state.waiting.size) return null
    state.readers++
    let released = false
    return () => {
      if (released) return
      released = true
      state.readers--
      this.advance(key, state)
    }
  }

  async write<T>(filename: string, signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
    if (signal?.aborted) throw cancelled()
    const { key, state } = this.access(filename)
    if (state.readers || state.writing) {
      await new Promise<void>((resolve, reject) => {
        const grant = () => { signal?.removeEventListener('abort', abort); resolve() }
        const abort = () => { state.waiting.delete(grant); reject(cancelled()) }
        state.waiting.add(grant)
        signal?.addEventListener('abort', abort, { once: true })
      })
    } else state.writing = true
    try {
      if (signal?.aborted) throw cancelled()
      return await action()
    } finally {
      state.writing = false
      this.advance(key, state)
    }
  }
}

// Preparing a repair backup serializes publishers but leaves the old cache available to queries.
export const cachePublications = new CacheAccess()
export const publishedCacheAccess = new CacheAccess()
