/** Main-only literal matching. Only ASCII letters form case pairs; there is no /i Unicode folding. */
export function createLiteralMatcher(keyword: string): (text: string, ownedLength: number) => Iterable<number> {
  if (keyword.length === 0) throw new Error('Invalid literal search keyword')
  const source = /[A-Za-z]/.test(keyword)
    ? keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/[A-Za-z]/g, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`)
    : null
  return function* (text, ownedLength) {
    if (source === null) {
      for (let offset = text.indexOf(keyword); offset >= 0 && offset < ownedLength; offset = text.indexOf(keyword, offset + 1)) yield offset
      return
    }
    // A local stateful matcher makes interleaved chunk iterators independent. All metacharacters
    // are escaped, so user input cannot introduce operators, repetition or catastrophic backtracking.
    const matcher = new RegExp(source, 'g')
    for (let match = matcher.exec(text); match !== null && match.index < ownedLength; match = matcher.exec(text)) {
      const offset = match.index
      matcher.lastIndex = offset + 1 // Count overlapping occurrences, not only regex's disjoint matches.
      yield offset
    }
  }
}
