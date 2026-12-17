import type { BookStatus } from '../../shared/domain'

/** Used only while creating a record that has no explicit status. */
export function initialBookStatus(anchorOffset: number, percentage: number, lastReadAt: string | null): BookStatus {
  if (percentage >= 100) return 'finished'
  return anchorOffset > 0 || lastReadAt !== null ? 'reading' : 'unread'
}
