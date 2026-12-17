import { useEffect, useState } from 'react'
import type { DailyReading, ReadingSummary, ReadingSummaryRequest } from '../../shared/ipc'
import '../styles/reading-stats.css'
import { ClearReadingStats } from '../features/reading-stats/ClearReadingStats'

const ranges = [7, 30, 'all'] as const
type Range = ReadingSummaryRequest['range']
const count = new Intl.NumberFormat('zh-CN')

function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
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
  const monthly = days.length > 31
  const points = monthly ? byMonth(days) : days
  const [index, setIndex] = useState(points.length - 1)
  const current = points[index]!
  const peak = Math.max(1, ...points.map(day => day.seconds))
  return <section className="reading-trend" aria-label="阅读趋势">
    <header>
      <h2>阅读趋势 <small>{monthly ? '按月' : '按日'}</small></h2>
      <span aria-live="polite">{current.date}　{duration(current.seconds)} · {count.format(current.characters)} 字</span>
    </header>
    <div className="reading-bars">
      {points.map((point, i) => (
        <button key={point.date} aria-pressed={i === index} tabIndex={i === index ? 0 : -1}
          aria-label={point.date + '，' + duration(point.seconds) + '，' + count.format(point.characters) + ' 字'}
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
  const [limit, setLimit] = useState(20)
  if (!data.seconds) return <section className="stats-empty">
    <h2>这段时间还没有阅读记录</h2>
    <p>打开一本书，在正文中翻页或滚动后开始计时。</p>
  </section>
  return <>
    <dl className="reading-totals">
      <div><dt>有效阅读</dt><dd>{duration(data.seconds)}</dd></div>
      <div><dt>估算字数</dt><dd>{count.format(data.characters)}</dd></div>
      <div><dt>连续阅读</dt><dd>{data.streak} 天</dd></div>
    </dl>
    <Trend days={data.days} />
    <section className="stats-books" aria-label="书籍进度">
      <h2>书籍进度 <small>{data.books.length} 本</small></h2>
      {data.books.slice(0, limit).map(book => <div className="stats-book" key={book.bookId}>
        <div><strong>{book.title}</strong><small>{duration(book.seconds)} · {count.format(book.characters)} 字</small></div>
        <progress max={100} value={book.percentage} aria-label={book.title + ' 阅读进度'} />
        <span>{book.percentage.toFixed(1)}%</span>
      </div>)}
      {limit < data.books.length && <button className="secondary-button" onClick={() => setLimit(limit + 20)}>显示更多</button>}
    </section>
  </>
}

export function ReadingStatsPage({ onBack }: { onBack: () => void }) {
  const [range, setRange] = useState<Range>(7)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<ReadingSummary | string>()
  const [cleared, setCleared] = useState(false)
  useEffect(() => {
    let current = true
    window.congRead.stats.summary({ range }).then(response => {
      if (current) setResult(response.ok ? response.value : response.error.message)
    }).catch(() => { if (current) setResult('无法读取阅读统计。') })
    return () => { current = false }
  }, [range, attempt])

  return <main className="stats-page" onKeyDown={e => { if (e.key === 'Escape') onBack() }}>
    <div className="stats-content">
      <button className="toolbar-button stats-back" autoFocus onClick={onBack}><span aria-hidden="true">← </span>返回书架</button>
      <header>
        <h1>阅读统计</h1>
        <div role="group" aria-label="统计范围">
          {ranges.map(value => <button className="toolbar-button" key={value} aria-pressed={range === value}
            onClick={() => { if (value !== range) { setResult(undefined); setRange(value) } }}>
            {value === 'all' ? '全部时间' : '最近 ' + value + ' 天'}</button>)}
        </div>
      </header>
      {result === undefined ? <p role="status">正在读取统计…</p>
        : typeof result === 'string' ? <p role="alert">{result} <button className="secondary-button"
          onClick={() => { setResult(undefined); setAttempt(n => n + 1) }}>重试</button></p>
        : <Summary data={result} key={range} />}
      <footer>
        <span>统计只保存在本机。离开阅读窗口或 90 秒没有操作时暂停计时。</span>
        <ClearReadingStats onCleared={() => {
          setCleared(true)
          setResult(undefined)
          setAttempt(n => n + 1)
        }} />
      </footer>
      {cleared && <p role="status">已清除全部阅读统计。</p>}
    </div>
  </main>
}
