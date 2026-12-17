export const READING_IDLE_MS = 90_000

export type ReadingSignal = 'interact' | 'position' | 'tick' | 'focus' | 'blur' | 'show' | 'hide' | 'suspend' | 'resume' | 'end'
export interface ActiveInterval { start: number; end: number }

/** One reader lifetime. Settle the previous interval before changing any activity gate. */
export class ReadingActivity {
  private awake = true
  private ended = false
  private lastInteraction: number | undefined
  private previous: number | undefined

  constructor(private visible: boolean, private focused: boolean) {}

  private get available() { return this.visible && this.focused && this.awake && !this.ended }
  get active() { return this.lastInteraction !== undefined }
  get interactionTime() { return this.lastInteraction }

  advance(signal: ReadingSignal, now: number): ActiveInterval | undefined {
    if (this.ended) return
    const start = this.previous ?? now
    this.previous = now
    let interval: ActiveInterval | undefined
    if (this.lastInteraction !== undefined) {
      const deadline = this.lastInteraction + READING_IDLE_MS
      const end = Math.min(now, deadline)
      if (end > start) interval = { start, end }
      if (now >= deadline || now < start) this.lastInteraction = undefined
    }

    switch (signal) {
      case 'focus': this.focused = true; break
      case 'blur': this.focused = false; break
      case 'show': this.visible = true; break
      case 'hide': this.visible = false; break
      case 'suspend': this.awake = false; break
      case 'resume': this.awake = true; break
      case 'end': this.ended = true; break
      case 'interact': if (this.available) this.lastInteraction = now; break
    }
    if (!this.available) this.lastInteraction = undefined
    return interval
  }
}
