import { useEffect, useState } from 'react'
import type { Book } from '../../../shared/models'
import { DefaultCover } from './DefaultCover'

export function BookCover({ book, assetId }: { book: Book; assetId?: string }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    if (!assetId) return
    let active = true
    void window.congRead.library.cover({ bookId: book.id, action: 'thumbnail' }).then(result => {
      if (active && result.ok) setSrc(result.value)
    }, () => { if (active) setSrc(null) })
    return () => { active = false }
  }, [assetId, book.id])
  if (!src) return <DefaultCover title={book.title} contentHash={book.contentHash} />
  return <span className="book-cover" aria-hidden="true"><img src={src} alt="" onError={() => setSrc(null)} /></span>
}
