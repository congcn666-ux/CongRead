export interface ReadingRow {
  bookId: string
  title: string
  percentage: number
  start: number
  end: number
  seconds: number
  characters: number
}

export interface DailyReading {
  date: string
  seconds: number
  characters: number
}

export interface BookReading {
  bookId: string
  title: string
  percentage: number
  seconds: number
  characters: number
}

export function calendarDay(time: number, offset = 0) {
  const date = new Date(time)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime()
}

export function dayKey(time: number) {
  const date = new Date(time)
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-')
}

export function aggregateReading(rows: Iterable<ReadingRow>, now: number) {
  const days = new Map<string, DailyReading>()
  const books = new Map<string, BookReading>()
  let seconds = 0, characters = 0
  for (const row of rows) {
    if (row.end <= row.start || row.seconds <= 0) continue
    const { bookId, title, percentage } = row
    const book = books.get(bookId) ?? { bookId, title, percentage, seconds: 0, characters: 0 }
    book.seconds += row.seconds
    book.characters += row.characters
    books.set(bookId, book)
    seconds += row.seconds
    characters += row.characters

    // Cumulative rounding preserves both totals, even across short or long DST days.
    let usedSeconds = 0, usedCharacters = 0
    for (let time = row.start; time < row.end;) {
      const next = Math.min(calendarDay(time, 1), row.end)
      const fraction = (next - row.start) / (row.end - row.start)
      const date = dayKey(time)
      const day = days.get(date) ?? { date, seconds: 0, characters: 0 }
      const elapsed = Math.floor(row.seconds * fraction)
      const position = Math.floor(row.characters * fraction)
      day.seconds += elapsed - usedSeconds
      day.characters += position - usedCharacters
      days.set(date, day)
      usedSeconds = elapsed
      usedCharacters = position
      time = next
    }
  }
  const readOn = (time: number) => !!days.get(dayKey(time))?.seconds
  let cursor = readOn(now) ? calendarDay(now) : calendarDay(now, -1)
  let streak = 0
  while (readOn(cursor)) {
    streak++
    cursor = calendarDay(cursor, -1)
  }
  return {
    seconds, characters, streak,
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    books: [...books.values()].sort((a, b) => b.seconds - a.seconds || a.bookId.localeCompare(b.bookId)),
  }
}
