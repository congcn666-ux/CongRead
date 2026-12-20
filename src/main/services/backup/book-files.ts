export function primaryBookFile(format: unknown) {
  switch (format) {
    case 'txt': return 'content.txt'
    case 'epub': return 'source.epub'
    case 'pdf': return 'source.pdf'
    default: return null
  }
}
