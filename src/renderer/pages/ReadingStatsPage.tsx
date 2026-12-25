import { useEffect, useMemo, useState } from 'react'
import type { DailyReading, ReadingSummary, ReadingSummaryRequest } from '../../shared/ipc'
import '../styles/reading-stats.css'
import { ClearReadingStats } from '../features/reading-stats/ClearReadingStats'
import { localizeMessage, useLocale, useTr, type ResolvedLocale } from '../i18n'

const ranges = [7, 30, 'all'] as const
type Range = ReadingSummaryRequest['range']

function duration(seconds: number, locale: ResolvedLocale) {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  if (locale === 'en') {
    if (!hours && !minutes) return `${seconds}s`
    return [hours && `${hours}h`, minutes && `${minutes}m`].filter(Boolean).join(' ')
  }
  if (!hours && !minutes) return seconds + ' 秒'
  return [hours && hours + ' 小时', minutes && minutes + ' 分钟'].filter(Boolean).join(' ')
}

function byMonth(days: DailyReading[]) {
  const months = new Map<string, DailyReading>()
  for (const day of days) {
    const date = day.date.slice(0, 7)
    const month = months.get(date) ?? { date, seconds: 0, characters: 0 }
    month.seconds += day.seconds
    month.characters += day.characters
    months.set(date, month)
  }
  return [...months.values()]
}

function Trend({ days }: { days: DailyReading[] }) {
  const locale = useLocale()
  const tr = useTr()
  const count = useMemo(() => new Intl.NumberFormat(locale === 'en' ? 'en-US' : 'zh-CN'), [locale])
  const monthly = days.length > 31
  const points = monthly ? byMonth(days) : days
  const [index, setIndex] = useState(points.length - 1)
  const current = points[index]!
  const peak = Math.max(1, ...points.map(day => day.seconds))
  const unitChars = (n: number) => locale === 'en' ? `${count.format(n)} chars` : `${count.format(n)} 字`
  return <section className="reading-trend" aria-label={tr('阅读趋势', 'Reading trend')}>
    <header>
      <h2>{tr('阅读趋势', 'Reading trend')} <small>{monthly ? tr('按月', 'Monthly') : tr('按日', 'Daily')}</small></h2>
      <span aria-live="polite">
        {current.date}{locale === 'en' ? '  ' : '　'}{duration(current.seconds, locale)} · {unitChars(current.characters)}
      </span>
    </header>
    <div className="reading-bars">
      {points.map((point, i) => (
        <button key={point.date} aria-pressed={i === index} tabIndex={i === index ? 0 : -1}
          aria-label={locale === 'en'
            ? `${point.date}, ${duration(point.seconds, locale)}, ${unitChars(point.characters)}`
            : point.date + '，' + duration(point.seconds, locale) + '，' + unitChars(point.characters)}
          onClick={() => setIndex(i)} onFocus={() => setIndex(i)}
          onKeyDown={event => {
            const target = event.key === 'ArrowRight' ? i + 1 : event.key === 'ArrowLeft' ? i - 1
              : event.key === 'Home' ? 0 : event.key === 'End' ? points.length - 1 : null
            if (target === null) return
            event.preventDefault()
            const buttons = event.currentTarget.parentElement!.querySelectorAll('button')
            buttons[target]?.focus()
          }}>
          <span><i style={{ height: point.seconds ? Math.max(3, 100 * point.seconds / peak) + '%' : '2px' }} /></span>
          <small>{points.length <= 8 ? point.date.slice(5).replace('-', '/') : ''}</small>
        </button>
      ))}
    </div>
    {points.length > 8 && <div className="trend-dates"><span>{points[0].date}</span><span>{points.at(-1)!.date}</span></div>}
  </section>
}

function Summary({ data }: { data: ReadingSummary }) {
  const locale = useLocale()
  const tr = useTr()
  const count = useMemo(() => new Intl.NumberFormat(locale === 'en' ? 'en-US' : 'zh-CN'), [locale])
  const [limit, setLimit] = useState(20)
  if (!data.seconds) return <section className="stats-empty">
    <h2>{tr('这段时间还没有阅读记录', 'No reading activity in this period')}</h2>
    <p>{tr('打开一本书，在正文中翻页或滚动后开始计时。', 'Open a book and turn pages or scroll to start tracking reading time.')}</p>
  </section>
  return <>
    <dl className="reading-totals">
      <div><dt>{tr('有效阅读', 'Active reading')}</dt><dd>{duration(data.seconds, locale)}</dd></div>
      <div><dt>{tr('估算字数', 'Estimated chars')}</dt><dd>{count.format(data.characters)}</dd></div>
      <div><dt>{tr('连续阅读', 'Streak')}</dt><dd>{locale === 'en' ? `${data.streak} ${data.streak === 1 ? 'day' : 'days'}` : `${data.streak} 天`}</dd></div>
    </dl>
    <Trend days={data.days} />
    <section className="stats-books" aria-label={tr('书籍进度', 'Book progress')}>
      <h2>{tr('书籍进度', 'Book progress')} <small>{locale === 'en' ? `${data.books.length} ${data.books.length === 1 ? 'book' : 'books'}` : `${data.books.length} 本`}</small></h2>
      {data.books.slice(0, limit).map(book => <div className="stats-book" key={book.bookId}>
        <div><strong>{book.title}</strong><small>{duration(book.seconds, locale)} · {locale === 'en' ? `${count.format(book.characters)} chars` : `${count.format(book.characters)} 字`}</small></div>
        <progress max={100} value={book.percentage} aria-label={locale === 'en' ? `${book.title} reading progress` : book.title + ' 阅读进度'} />
        <span>{book.percentage.toFixed(1)}%</span>
      </div>)}
      {limit < data.books.length && <button className="secondary-button" onClick={() => setLimit(limit + 20)}>{tr('显示更多', 'Show more')}</button>}
    </section>
  </>
}

export function ReadingStatsPage({ onBack }: { onBack: () => void }) {
  const locale = useLocale()
  const tr = useTr()
  const [range, setRange] = useState<Range>(7)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<ReadingSummary | string>()
  const [cleared, setCleared] = useState(false)
  useEffect(() => {
    let current = true
    window.congRead.stats.summary({ range }).then(response => {
      if (current) setResult(response.ok ? response.value : localizeMessage(response.error.message, locale))
    }).catch(() => { if (current) setResult(locale === 'en' ? 'Unable to load reading statistics.' : '无法读取阅读统计。') })
    return () => { current = false }
  }, [range, attempt, locale])

  return <main className="stats-page" onKeyDown={e => { if (e.key === 'Escape') onBack() }}>
    <div className="stats-content">
      <button className="toolbar-button stats-back" autoFocus onClick={onBack}><span aria-hidden="true">← </span>{tr('返回书架', 'Back to Library')}</button>
      <header>
        <h1>{tr('阅读统计', 'Reading Statistics')}</h1>
        <div role="group" aria-label={tr('统计范围', 'Date range')}>
          {ranges.map(value => <button className="toolbar-button" key={value} aria-pressed={range === value}
            onClick={() => { if (value !== range) { setResult(undefined); setRange(value) } }}>
            {value === 'all' ? tr('全部时间', 'All time') : locale === 'en' ? `Last ${value} days` : '最近 ' + value + ' 天'}</button>)}
        </div>
      </header>
      {result === undefined ? <p role="status">{tr('正在读取统计…', 'Loading statistics…')}</p>
        : typeof result === 'string' ? <p role="alert">{result} <button className="secondary-button"
          onClick={() => { setResult(undefined); setAttempt(n => n + 1) }}>{tr('重试', 'Retry')}</button></p>
        : <Summary data={result} key={range} />}
      <footer>
        <span>{tr('统计只保存在本机。离开阅读窗口或 90 秒没有操作时暂停计时。', 'Statistics stay on this device. Timer pauses when leaving the window or after 90s of inactivity.')}</span>
        <ClearReadingStats onCleared={() => {
          setCleared(true)
          setResult(undefined)
          setAttempt(n => n + 1)
        }} />
      </footer>
      {cleared && <p role="status">{tr('已清除全部阅读统计。', 'All reading statistics cleared.')}</p>}
    </div>
  </main>
}
