import { useLocale } from '../../i18n'

const graphemesZh = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })
const graphemesEn = new Intl.Segmenter('en-US', { granularity: 'grapheme' })

export function DefaultCover({ title, contentHash }: { title: string; contentHash: string }) {
  const locale = useLocale()
  const seed = Number.parseInt(contentHash.slice(0, 8), 16)
  const graphemes = locale === 'en' ? graphemesEn : graphemesZh
  const first = graphemes.segment(title.trim()).containing(0)?.segment ?? (locale === 'en' ? 'B' : '书')
  const bandY = 66 + ((seed >>> 3) % 10)
  const accentX = 50 + ((seed >>> 7) % 10)
  return (
    <span className={`book-cover cover-${seed & 3}`} aria-hidden="true">
      <svg viewBox="0 0 74 98" fill="none" focusable="false">
        <rect x="0" y="0" width="9" height="98" fill="#000" opacity=".18" />
        <line x1="9.5" y1="0" x2="9.5" y2="98" stroke="currentColor" strokeWidth=".6" opacity=".32" />
        <rect x="15" y="10" width="52" height="78" rx="1.5" stroke="currentColor" strokeWidth=".65" opacity=".34" />
        <line x1="19" y1="15" x2="63" y2="15" stroke="currentColor" strokeWidth=".55" opacity=".42" />
        <line x1="19" y1={bandY} x2="63" y2={bandY} stroke="currentColor" strokeWidth=".55" opacity=".42" />
        <rect x={accentX} y={bandY + 6} width="7" height="10" rx="1" stroke="currentColor" strokeWidth=".7" opacity=".5" />
      </svg>
      <span>{first}</span>
    </span>
  )
}
