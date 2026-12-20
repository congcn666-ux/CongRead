import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import type { ReadingActivitySignal } from '../../../shared/ipc'

const POSITION_REPORT_DELAY_MS = 1_000
const INTERACTION_REPORT_INTERVAL_MS = 1_000

interface ActivityReporter {
  interact(): void
  schedulePosition(): void
  resetPosition(previousOffset: number): void
  end(): Promise<void>
}

export function useReadingActivity(bookId: string | null, anchor: RefObject<number>) {
  const reporter = useRef<ActivityReporter | null>(null)

  useLayoutEffect(() => {
    const stats = window.congRead.stats
    if (!bookId || !stats?.activity) return

    let positionTimer: ReturnType<typeof setTimeout> | undefined
    let lastOffset = anchor.current
    let lastInteraction = -Infinity
    let ended: Promise<void> | undefined

    const report = (signal: ReadingActivitySignal, offset = anchor.current) => {
      lastOffset = offset
      return stats.activity({ bookId, signal, offset }).then(() => undefined, () => undefined)
    }

    const cancelPositionTimer = () => {
      clearTimeout(positionTimer)
      positionTimer = undefined
    }

    const flushPosition = () => {
      cancelPositionTimer()
      if (!ended && anchor.current !== lastOffset) void report('position')
    }

    const reportVisibility = () => {
      cancelPositionTimer()
      lastInteraction = -Infinity
      if (!ended) void report(document.visibilityState === 'visible' ? 'show' : 'hide')
    }

    const blur = () => {
      lastInteraction = -Infinity
      flushPosition()
    }

    const end = () => {
      cancelPositionTimer()
      return ended ??= report('end')
    }
    const unload = () => { void end() }

    reporter.current = {
      interact: () => {
        if (ended || document.visibilityState !== 'visible' || !document.hasFocus()) return
        const now = performance.now()
        if (now - lastInteraction < INTERACTION_REPORT_INTERVAL_MS) return
        lastInteraction = now
        void report('interact')
      },
      schedulePosition: () => {
        if (ended || positionTimer !== undefined || anchor.current === lastOffset) return
        positionTimer = setTimeout(flushPosition, POSITION_REPORT_DELAY_MS)
      },
      resetPosition: (previousOffset) => {
        if (ended || previousOffset === anchor.current) return
        cancelPositionTimer()
        lastInteraction = -Infinity
        // Settle the reading segment at its last anchor before a navigation jump.
        void report('hide', previousOffset)
        if (document.visibilityState === 'visible') void report('show')
      },
      end,
    }

    void report('start')
    if (document.visibilityState !== 'visible') reportVisibility()
    const disposePower = window.congRead.onPowerStateChanged?.(() => {
      cancelPositionTimer()
      lastInteraction = -Infinity
    })
    document.addEventListener('visibilitychange', reportVisibility)
    window.addEventListener('blur', blur)
    window.addEventListener('beforeunload', unload)
    return () => {
      disposePower?.()
      document.removeEventListener('visibilitychange', reportVisibility)
      window.removeEventListener('blur', blur)
      window.removeEventListener('beforeunload', unload)
      reporter.current = null
      void end()
    }
  }, [bookId, anchor])

  return {
    recordInteraction: useCallback((event: Pick<Event, 'isTrusted'>) => {
      if (event.isTrusted) reporter.current?.interact()
    }, []),
    recordPosition: useCallback(() => reporter.current?.schedulePosition(), []),
    resetReadingPosition: useCallback((previousOffset: number) => reporter.current?.resetPosition(previousOffset), []),
    endReadingActivity: useCallback(async () => { await reporter.current?.end() }, []),
  }
}
