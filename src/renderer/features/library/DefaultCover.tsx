const graphemes = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })

export function DefaultCover({ title, contentHash }: { title: string; contentHash: string }) {
  const seed = Number.parseInt(contentHash.slice(0, 8), 16)
  const first = graphemes.segment(title.trim()).containing(0)?.segment ?? '书'
  const peak = 22 + ((seed >>> 2) % 42)
  const sun = 18 + ((seed >>> 8) % 43)
  return (
    <span className={`book-cover cover-${seed & 3}`} aria-hidden="true">
      <svg viewBox="0 0 74 98" fill="currentColor" focusable="false">
        <circle cx={sun} cy="57" r="6" opacity=".64" />
        <path d={`M0 82 L${peak} 58 L74 80 V98 H0Z`} opacity=".2" />
        <path d={`M0 88 Q18 80 ${74 - peak} 83 T74 71 V98 H0Z`} opacity=".25" />
        <path d="M10 0V98 M15 9H68 M15 11H68" stroke="currentColor" strokeWidth=".6" opacity=".52" />
      </svg>
      <span>{first}</span>
    </span>
  )
}
