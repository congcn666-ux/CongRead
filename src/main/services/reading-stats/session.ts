import { randomUUID } from 'node:crypto'
import { ReadingActivity, type ReadingSignal } from './activity'

export const HEARTBEAT_MS = 15_000

export interface ReadingCheckpoint {
  id: string
  bookId: string
  start: number
  end: number
  characters: number
  lastActivity: number
}

/** A checkpoint is a complete, closed interval. Recovery never extends it to the next launch. */
export class ReadingSession {
  private readonly activity: ReadingActivity
  private timer?: ReturnType<typeof setInterval>
  private current?: ReadingCheckpoint
  private origin = 0
  private furthest = 0
  private readonly pending = new Map<string, ReadingCheckpoint>()

  constructor(private readonly bookId: string, visible: boolean, focused: boolean,
    private readonly save: (checkpoint: ReadingCheckpoint) => boolean, private readonly now = Date.now) {
    this.activity = new ReadingActivity(visible, focused)
  }

  signal(signal: ReadingSignal, offset = this.furthest) {
    const now = this.now()
    const previousInteraction = this.activity.interactionTime
    const interval = this.activity.advance(signal, now)
    if (previousInteraction !== undefined && (!interval || interval.end === now)) this.furthest = Math.max(this.furthest, offset)
    if (interval) {
      this.current = {
        id: this.current?.id ?? randomUUID(), bookId: this.bookId,
        start: this.current?.start ?? interval.start, end: interval.end,
        characters: this.furthest - this.origin,
        lastActivity: signal === 'interact' && interval.end === now ? now : previousInteraction!,
      }
      this.pending.set(this.current.id, this.current)
    }
    const paused = !this.activity.active || (interval && interval.end < now)
    if (paused) this.current = undefined
    if (this.activity.active && (previousInteraction === undefined || paused)) this.origin = this.furthest = offset
    if (this.activity.active && !this.timer) {
      this.timer = setInterval(() => this.signal('tick'), HEARTBEAT_MS)
    }
    if (!this.activity.active && this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    if (paused || signal === 'tick') this.flush()
  }

  flush() {
    for (const [id, checkpoint] of this.pending) {
      if (!this.save(checkpoint)) return false
      this.pending.delete(id)
    }
    return true
  }
}
