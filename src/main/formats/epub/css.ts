import { ImportError } from '../../services/import/errors'

export const DEFAULT_EPUB_CSS_SCOPE = '.congread-epub-content'
const MAX_CSS_CHARS = 2 * 1024 * 1024
const MAX_CSS_TOKENS = 200_000
const MAX_NESTING_DEPTH = 4

interface CssToken {
  type: 'ident' | 'at' | 'hash' | 'string' | 'url' | 'func' | 'number' | 'delim' | 'ws'
  value: string
}

const ALLOWED_PROPERTIES = new Set([
  'text-align', 'text-indent', 'text-decoration', 'text-decoration-line', 'text-decoration-style',
  'text-transform', 'white-space', 'word-break', 'overflow-wrap', 'word-wrap', 'hyphens',
  'letter-spacing', 'word-spacing', 'vertical-align', 'direction', 'unicode-bidi', 'writing-mode',
  'text-emphasis', 'text-emphasis-style', 'text-emphasis-position', 'hanging-punctuation', 'line-break',
  'font-style', 'font-weight', 'font-variant', 'font-variant-caps', 'font-size', 'line-height', 'font-family',
  'color', 'background', 'background-color', 'opacity',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-width', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-style', 'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
  'border-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-radius', 'border-collapse', 'border-spacing',
  'width', 'max-width', 'min-width', 'height', 'max-height', 'min-height',
  'display', 'float', 'clear', 'box-sizing', 'overflow', 'overflow-x', 'overflow-y', 'visibility',
  'list-style', 'list-style-type', 'list-style-position',
  'break-before', 'break-after', 'break-inside', 'page-break-before', 'page-break-after', 'page-break-inside',
  'orphans', 'widows', 'caption-side', 'empty-cells', 'table-layout',
])

const ALLOWED_FUNCTIONS = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'calc', 'min', 'max', 'clamp'])
const ALLOWED_DISPLAY = new Set([
  'block', 'inline', 'inline-block', 'list-item', 'none', 'flex', 'inline-flex',
  'table', 'table-row', 'table-cell', 'table-header-group', 'table-row-group', 'table-footer-group',
  'table-caption', 'table-column', 'table-column-group', 'ruby', 'ruby-base', 'ruby-text',
])
const ALLOWED_SELECTOR_TAGS = new Set([
  'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav', 'figure', 'figcaption',
  'blockquote', 'pre', 'hr', 'br', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'address', 'details', 'summary',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'span', 'a', 'em', 'strong', 'i', 'b', 'u', 's', 'del', 'ins', 'mark',
  'small', 'sub', 'sup', 'code', 'kbd', 'samp', 'var', 'cite', 'q', 'abbr', 'dfn', 'time', 'ruby', 'rb', 'rt',
  'rp', 'rtc', 'bdi', 'bdo', 'wbr', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'colgroup', 'col', 'img', 'html', 'body',
])
const ALLOWED_PSEUDOS = new Set([
  'first-child', 'last-child', 'first-of-type', 'last-of-type', 'only-child', 'only-of-type',
  'empty', 'first-line', 'first-letter',
])
const ALLOWED_FUNC_PSEUDOS = new Set(['nth-child', 'nth-of-type'])
const SAFE_IDENT = /^-?[a-zA-Z_\p{L}][a-zA-Z0-9_\p{L}\p{N}-]*$/u
const SAFE_UNIT = /^[a-z]{1,8}$/
const SAFE_ID = /^[a-zA-Z0-9_.:-]+$/
const DANGEROUS_VALUE = /(?:javascript|vbscript|data|https?|file)\s*:|\/\/|expression\s*\(|<\/|@import|behavior|-moz-binding/i

function isHex(code: number) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102)
}

function isIdentStart(code: number) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128
}

function isIdentChar(code: number) {
  return isIdentStart(code) || (code >= 48 && code <= 57) || code === 45
}

function isWs(code: number) {
  return code === 32 || code === 9 || code === 10
}

function tokenizeCss(source: string): CssToken[] {
  if (source.length > MAX_CSS_CHARS) throw new ImportError('CONTENT_TOO_LARGE', { limit: 'resource' })
  const input = source.replace(/\r\n?|\f/g, '\n').replace(/\u0000/g, '\uFFFD')
  const tokens: CssToken[] = []
  let i = 0
  const len = input.length

  const push = (token: CssToken) => {
    if (tokens.length >= MAX_CSS_TOKENS) throw new ImportError('CONTENT_TOO_LARGE', { limit: 'resource' })
    tokens.push(token)
  }

  const readEscape = () => {
    i++ // skip backslash
    if (i >= len || input.charCodeAt(i) === 10) return '\uFFFD'
    if (isHex(input.charCodeAt(i))) {
      const start = i
      while (i < len && i - start < 6 && isHex(input.charCodeAt(i))) i++
      const code = Number.parseInt(input.slice(start, i), 16)
      if (i < len && isWs(input.charCodeAt(i))) i++
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\uFFFD'
      return String.fromCodePoint(code)
    }
    return input[i++]
  }

  const readIdent = () => {
    let out = ''
    while (i < len) {
      const ch = input.charCodeAt(i)
      if (ch === 92) {
        if (i + 1 >= len || input.charCodeAt(i + 1) === 10) break
        out += readEscape()
      } else if (isIdentChar(ch)) {
        out += input[i++]
      } else break
    }
    return out
  }

  const readString = (quote: number) => {
    let out = ''
    i++ // opening quote
    while (i < len) {
      const ch = input.charCodeAt(i)
      if (ch === quote) { i++; return out }
      if (ch === 10) return null
      if (ch === 92) {
        if (i + 1 < len && input.charCodeAt(i + 1) === 10) { i += 2; continue }
        out += readEscape()
      } else out += input[i++]
    }
    return out
  }

  const canStartIdent = (pos: number) => {
    if (pos >= len) return false
    const ch = input.charCodeAt(pos)
    if (isIdentStart(ch)) return true
    if (ch === 92) return pos + 1 < len && input.charCodeAt(pos + 1) !== 10
    if (ch === 45) {
      const next = pos + 1 < len ? input.charCodeAt(pos + 1) : 0
      return next === 45 || isIdentStart(next) || (next === 92 && pos + 2 < len && input.charCodeAt(pos + 2) !== 10)
    }
    return false
  }

  while (i < len) {
    const ch = input.charCodeAt(i)
    if (isWs(ch)) {
      while (i < len && isWs(input.charCodeAt(i))) i++
      push({ type: 'ws', value: ' ' })
      continue
    }
    if (ch === 47 && input.charCodeAt(i + 1) === 42) {
      const end = input.indexOf('*/', i + 2)
      i = end < 0 ? len : end + 2
      push({ type: 'ws', value: ' ' })
      continue
    }
    if (input.startsWith('<!--', i)) { i += 4; continue }
    if (input.startsWith('-->', i)) { i += 3; continue }
    if (ch === 34 || ch === 39) {
      const value = readString(ch)
      if (value !== null) push({ type: 'string', value })
      continue
    }
    if (ch === 35) {
      i++
      if (i < len && (isIdentChar(input.charCodeAt(i)) || input.charCodeAt(i) === 92)) {
        push({ type: 'hash', value: readIdent() })
      } else push({ type: 'delim', value: '#' })
      continue
    }
    if (ch === 64) {
      i++
      if (canStartIdent(i)) push({ type: 'at', value: readIdent().toLowerCase() })
      else push({ type: 'delim', value: '@' })
      continue
    }
    if ((ch >= 48 && ch <= 57) ||
      ((ch === 43 || ch === 45 || ch === 46) &&
        ((input.charCodeAt(i + 1) >= 48 && input.charCodeAt(i + 1) <= 57) ||
          (input.charCodeAt(i + 1) === 46 && input.charCodeAt(i + 2) >= 48 && input.charCodeAt(i + 2) <= 57)))) {
      const start = i
      if (ch === 43 || ch === 45) i++
      while (i < len && input.charCodeAt(i) >= 48 && input.charCodeAt(i) <= 57) i++
      if (input.charCodeAt(i) === 46 && input.charCodeAt(i + 1) >= 48 && input.charCodeAt(i + 1) <= 57) {
        i++
        while (i < len && input.charCodeAt(i) >= 48 && input.charCodeAt(i) <= 57) i++
      }
      if (input.charCodeAt(i) === 37) {
        i++
        push({ type: 'number', value: input.slice(start, i) })
      } else if (canStartIdent(i)) {
        const numEnd = i
        const unit = readIdent().toLowerCase()
        if (SAFE_UNIT.test(unit)) push({ type: 'number', value: input.slice(start, numEnd) + unit })
        else push({ type: 'delim', value: '?' })
      } else {
        push({ type: 'number', value: input.slice(start, i) })
      }
      continue
    }
    if (canStartIdent(i)) {
      const name = readIdent()
      if (input.charCodeAt(i) === 40) {
        i++
        const lower = name.toLowerCase()
        if (lower === 'url') {
          let probe = i
          while (probe < len && isWs(input.charCodeAt(probe))) probe++
          const next = input.charCodeAt(probe)
          if (next !== 34 && next !== 39) {
            i = probe
            let raw = ''
            while (i < len && input.charCodeAt(i) !== 41) {
              raw += input.charCodeAt(i) === 92 ? readEscape() : input[i++]
            }
            if (input.charCodeAt(i) === 41) i++
            push({ type: 'url', value: raw.trim() })
            continue
          }
        }
        push({ type: 'func', value: lower })
      } else {
        push({ type: 'ident', value: name })
      }
      continue
    }
    push({ type: 'delim', value: input[i++] })
  }
  return tokens
}

function escapeCssString(value: string) {
  return `"${value.replace(/[\\"\n\r\f<>]/g, ch => `\\${ch.codePointAt(0)!.toString(16)} `)}"`
}

function serializeValueTokens(tokens: CssToken[], allowStrings: boolean): string | null {
  const cleaned: CssToken[] = []
  let depth = 0
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.type === 'delim' && token.value === '!') {
      let j = i + 1
      while (j < tokens.length && tokens[j].type === 'ws') j++
      if (tokens[j]?.type === 'ident' && tokens[j].value.toLowerCase() === 'important') {
        i = j
        continue
      }
      return null
    }
    if (token.type === 'url' || token.type === 'at') return null
    if (token.type === 'func') {
      if (!ALLOWED_FUNCTIONS.has(token.value) || ++depth > 6) return null
    } else if (token.type === 'delim' && token.value === ')') {
      if (--depth < 0) return null
    } else if (token.type === 'delim' && !/^[,/+*().-]$/.test(token.value)) {
      return null
    }
    if (token.type === 'string') {
      if (!allowStrings || DANGEROUS_VALUE.test(token.value) || /[<>]/.test(token.value)) return null
    }
    if (token.type === 'ident' && (DANGEROUS_VALUE.test(token.value) || token.value.startsWith('--'))) return null
    if (token.type === 'hash' && !/^[0-9a-f]{3,8}$/i.test(token.value)) return null
    cleaned.push(token)
  }
  if (depth !== 0) return null
  const out: string[] = []
  for (const token of cleaned) {
    if (token.type === 'ws') {
      const prev = out.at(-1)
      if (prev && !prev.endsWith(' ') && !prev.endsWith('(')) out.push(' ')
    } else if (token.type === 'func') {
      out.push(`${token.value}(`)
    } else if (token.type === 'string') {
      out.push(escapeCssString(token.value))
    } else if (token.type === 'hash') {
      out.push(`#${token.value}`)
    } else if (token.type === 'delim' && (token.value === ',' || token.value === ')')) {
      if (out.at(-1) === ' ') out.pop()
      out.push(token.value === ',' ? ', ' : ')')
    } else if (token.type === 'ident') {
      if (!SAFE_IDENT.test(token.value)) return null
      out.push(token.value)
    } else {
      out.push(token.value)
    }
  }
  const text = out.join('').trim()
  if (!text || DANGEROUS_VALUE.test(text) || /[<>]/.test(text)) return null
  return text
}

function sanitizeDeclaration(name: string, valueTokens: CssToken[]): string | null {
  const prop = name.toLowerCase()
  if (!ALLOWED_PROPERTIES.has(prop)) return null
  const serialized = serializeValueTokens(valueTokens, prop === 'font-family')
  if (!serialized) return null
  if (prop === 'display' && !ALLOWED_DISPLAY.has(serialized.toLowerCase())) return null
  if (prop === 'float' && !['left', 'right', 'none', 'inherit'].includes(serialized.toLowerCase())) return null
  if (prop === 'clear' && !['left', 'right', 'both', 'none', 'inherit'].includes(serialized.toLowerCase())) return null
  if (prop === 'background') {
    const colorOnly = /^(?:#[0-9a-f]{3,8}|[a-z]{3,20}|(?:rgb|rgba|hsl|hsla)\([^()]+\))$/i
    if (!colorOnly.test(serialized)) return null
  }
  return `${prop}: ${serialized}`
}

function parseDeclarationTokens(tokens: CssToken[]) {
  const declarations: string[] = []
  let blockedCount = 0
  let i = 0
  while (i < tokens.length) {
    while (i < tokens.length && (tokens[i].type === 'ws' || (tokens[i].type === 'delim' && tokens[i].value === ';'))) i++
    if (i >= tokens.length) break
    let end = i
    let parens = 0
    while (end < tokens.length) {
      const tok = tokens[end]
      if (tok.type === 'func' || (tok.type === 'delim' && tok.value === '(')) parens++
      else if (tok.type === 'delim' && tok.value === ')' && parens > 0) parens--
      else if (parens === 0 && tok.type === 'delim' && tok.value === ';') break
      end++
    }
    const slice = tokens.slice(i, end)
    i = end + 1
    const colon = slice.findIndex(tok => tok.type === 'delim' && tok.value === ':')
    if (colon <= 0) { blockedCount++; continue }
    const propTokens = slice.slice(0, colon).filter(tok => tok.type !== 'ws')
    if (propTokens.length !== 1 || propTokens[0].type !== 'ident') { blockedCount++; continue }
    const sanitized = sanitizeDeclaration(propTokens[0].value, slice.slice(colon + 1))
    if (sanitized) declarations.push(sanitized)
    else blockedCount++
  }
  return { css: declarations.join('; '), blockedCount }
}

export function sanitizeCssDeclarations(styleText: string) {
  return parseDeclarationTokens(tokenizeCss(styleText))
}

function sanitizeSingleSelector(tokens: CssToken[], scope: string): string | null {
  let i = 0
  while (i < tokens.length && tokens[i].type === 'ws') i++
  let end = tokens.length
  while (end > i && tokens[end - 1].type === 'ws') end--
  if (i >= end) return null

  const parts: string[] = []
  let rootOnly = false
  let atRoot = false
  let pendingSpace = false

  while (i < end) {
    const tok = tokens[i]
    if (tok.type === 'ws') {
      pendingSpace = parts.length > 0 || rootOnly
      i++
      continue
    }
    if (tok.type === 'delim' && (tok.value === '>' || tok.value === '+' || tok.value === '~')) {
      if (tok.value === '>') {
        if (!parts.length && !rootOnly) return null
        atRoot = false
      } else if (!parts.length || atRoot) {
        return null
      }
      pendingSpace = false
      parts.push(` ${tok.value} `)
      i++
      while (i < end && tokens[i].type === 'ws') i++
      continue
    }
    if (pendingSpace) {
      if (parts.length > 0) parts.push(' ')
      atRoot = false
      pendingSpace = false
    }
    if (tok.type === 'ident') {
      const tag = tok.value.toLowerCase()
      if (!ALLOWED_SELECTOR_TAGS.has(tag)) return null
      if (tag === 'html' || tag === 'body') {
        if (!parts.length && !rootOnly) {
          rootOnly = true
          atRoot = true
        } else return null
      } else {
        parts.push(tag)
      }
      i++
      continue
    }
    if (tok.type === 'delim' && tok.value === '.') {
      const next = tokens[++i]
      if (next?.type !== 'ident' || !SAFE_IDENT.test(next.value)) return null
      parts.push(`.${next.value}`)
      i++
      continue
    }
    if (tok.type === 'hash') {
      if (!SAFE_ID.test(tok.value)) return null
      parts.push(`[data-epub-id=${escapeCssString(tok.value)}]`)
      i++
      continue
    }
    if (tok.type === 'delim' && tok.value === '[') {
      i++
      while (i < end && tokens[i].type === 'ws') i++
      const attr = tokens[i]
      if (attr?.type !== 'ident' || !['dir', 'lang'].includes(attr.value.toLowerCase())) return null
      i++
      while (i < end && tokens[i].type === 'ws') i++
      let expr = `[${attr.value.toLowerCase()}`
      if (tokens[i]?.type === 'delim' && tokens[i].value === '=') {
        i++
        while (i < end && tokens[i].type === 'ws') i++
        const val = tokens[i]
        if (!val || (val.type !== 'ident' && val.type !== 'string') || !/^[a-zA-Z0-9_-]{1,32}$/.test(val.value)) return null
        expr += `=${escapeCssString(val.value)}`
        i++
        while (i < end && tokens[i].type === 'ws') i++
      }
      if (tokens[i]?.type !== 'delim' || tokens[i].value !== ']') return null
      parts.push(`${expr}]`)
      i++
      continue
    }
    if (tok.type === 'delim' && tok.value === ':') {
      let colons = ':'
      i++
      if (tokens[i]?.type === 'delim' && tokens[i].value === ':') { colons = '::'; i++ }
      const pseudo = tokens[i]
      if (pseudo?.type === 'ident' && ALLOWED_PSEUDOS.has(pseudo.value.toLowerCase())) {
        parts.push(`${colons}${pseudo.value.toLowerCase()}`)
        i++
        continue
      }
      if (colons === ':' && pseudo?.type === 'func' && ALLOWED_FUNC_PSEUDOS.has(pseudo.value)) {
        i++
        let arg = ''
        while (i < end && !(tokens[i].type === 'delim' && tokens[i].value === ')')) {
          const item = tokens[i++]
          if (item.type === 'ws') continue
          if (item.type === 'number' || item.type === 'ident' || (item.type === 'delim' && (item.value === '+' || item.value === '-'))) {
            arg += item.value
          } else return null
        }
        if (tokens[i]?.type !== 'delim' || tokens[i].value !== ')' || !/^(?:odd|even|[+-]?\d*n(?:[+-]\d+)?|[+-]?\d+)$/i.test(arg)) return null
        parts.push(`:${pseudo.value}(${arg.toLowerCase()})`)
        i++
        continue
      }
      return null
    }
    return null
  }

  const body = parts.join('').trim()
  if (!body) return rootOnly ? scope : null
  if (/^[>+~]\s*$/.test(body) || /[>+~]\s*$/.test(body)) return null
  if (rootOnly && /^[.:[]/.test(body) && !parts[0]?.startsWith(' ')) return `${scope}${body}`
  return `${scope} ${body}`
}

function sanitizeSelectors(tokens: CssToken[], scope: string) {
  const result: string[] = []
  let start = 0
  let parens = 0
  for (let i = 0; i <= tokens.length; i++) {
    const tok = tokens[i]
    if (tok?.type === 'func' || (tok?.type === 'delim' && tok.value === '(')) parens++
    else if (tok?.type === 'delim' && tok.value === ')' && parens > 0) parens--
    if (i === tokens.length || (parens === 0 && tok.type === 'delim' && tok.value === ',')) {
      const sel = sanitizeSingleSelector(tokens.slice(start, i), scope)
      if (sel) result.push(sel)
      start = i + 1
    }
  }
  return result
}

function sanitizeMediaPrelude(tokens: CssToken[]): string | null {
  const out: string[] = []
  let depth = 0
  for (const tok of tokens) {
    if (tok.type === 'ws') {
      const prev = out.at(-1)
      if (prev && !prev.endsWith(' ') && !prev.endsWith('(')) out.push(' ')
    } else if (tok.type === 'ident') {
      if (!SAFE_IDENT.test(tok.value) || DANGEROUS_VALUE.test(tok.value)) return null
      out.push(tok.value.toLowerCase())
    } else if (tok.type === 'number') {
      out.push(tok.value)
    } else if (tok.type === 'delim' && /^[:(),/-]$/.test(tok.value)) {
      if (tok.value === '(') { if (++depth > 4) return null; out.push('(') }
      else if (tok.value === ')') { if (--depth < 0) return null; if (out.at(-1) === ' ') out.pop(); out.push(')') }
      else if (tok.value === ':') { if (out.at(-1) === ' ') out.pop(); out.push(': ') }
      else if (tok.value === ',') { if (out.at(-1) === ' ') out.pop(); out.push(', ') }
      else out.push(tok.value)
    } else return null
  }
  if (depth !== 0) return null
  const text = out.join('').trim()
  return text && !DANGEROUS_VALUE.test(text) ? text : null
}

function findMatchingBrace(tokens: CssToken[], openIndex: number) {
  let depth = 1
  for (let i = openIndex + 1; i < tokens.length; i++) {
    if (tokens[i].type === 'delim' && tokens[i].value === '{') depth++
    else if (tokens[i].type === 'delim' && tokens[i].value === '}') {
      if (--depth === 0) return i
    }
  }
  return tokens.length
}

export interface SanitizedCssResult {
  readonly css: string
  readonly imports: readonly string[]
  readonly blockedCount: number
}

function sanitizeRules(tokens: CssToken[], scope: string, depth: number, imports: string[]) {
  const rules: string[] = []
  let blockedCount = 0
  let i = 0
  while (i < tokens.length) {
    while (i < tokens.length && (tokens[i].type === 'ws' || (tokens[i].type === 'delim' && tokens[i].value === ';'))) i++
    if (i >= tokens.length) break

    if (tokens[i].type === 'at') {
      const keyword = tokens[i].value
      let j = i + 1
      while (j < tokens.length && !(tokens[j].type === 'delim' && (tokens[j].value === ';' || tokens[j].value === '{'))) j++
      const prelude = tokens.slice(i + 1, j)
      if (tokens[j]?.type === 'delim' && tokens[j].value === '{') {
        const close = findMatchingBrace(tokens, j)
        const block = tokens.slice(j + 1, close)
        i = close + 1
        if (keyword === 'media' && depth < MAX_NESTING_DEPTH) {
          const media = sanitizeMediaPrelude(prelude)
          if (media) {
            const inner = sanitizeRules(block, scope, depth + 1, imports)
            blockedCount += inner.blockedCount
            if (inner.rules.length) rules.push(`@media ${media} { ${inner.rules.join(' ')} }`)
            continue
          }
        }
        blockedCount++
        continue
      }
      i = j + 1
      if (keyword === 'import' && depth === 0) {
        const target = prelude.find(tok => tok.type === 'string' || tok.type === 'url')
        if (target) imports.push(target.value)
        else {
          const funcIndex = prelude.findIndex(tok => tok.type === 'func' && tok.value === 'url')
          const str = funcIndex >= 0 ? prelude.slice(funcIndex + 1).find(tok => tok.type === 'string') : undefined
          if (str) imports.push(str.value)
          else blockedCount++
        }
      } else {
        blockedCount++
      }
      continue
    }

    let open = i
    while (open < tokens.length && !(tokens[open].type === 'delim' && (tokens[open].value === '{' || tokens[open].value === ';'))) open++
    if (open >= tokens.length || tokens[open].value === ';') {
      blockedCount++
      i = open + 1
      continue
    }
    const close = findMatchingBrace(tokens, open)
    const selectors = sanitizeSelectors(tokens.slice(i, open), scope)
    const body = parseDeclarationTokens(tokens.slice(open + 1, close))
    blockedCount += body.blockedCount
    if (selectors.length && body.css) {
      rules.push(`${selectors.join(', ')} { ${body.css}; }`)
    } else if (!selectors.length) {
      blockedCount++
    }
    i = close + 1
  }
  return { rules, blockedCount }
}

export function sanitizeEpubCss(source: string, scope = DEFAULT_EPUB_CSS_SCOPE): SanitizedCssResult {
  const imports: string[] = []
  const { rules, blockedCount } = sanitizeRules(tokenizeCss(source), scope, 0, imports)
  return { css: rules.join('\n'), imports, blockedCount }
}
