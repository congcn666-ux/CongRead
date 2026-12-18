import { LocatorValidationError } from '../../../shared/locator'

const MAX_CFI_LENGTH = 4096
const MAX_CFI_STEPS = 128
const SPECIAL_ASSERTION = /[\[\](),;=^]/g

export interface ParsedEpubCfi {
  readonly spineIndex: number
  readonly spineId: string | null
  readonly elementSteps: readonly number[]
  readonly elementId: string | null
  readonly textStep: number | null
  readonly charOffset: number | null
}

export function escapeCfiAssertion(value: string): string {
  return value.replace(SPECIAL_ASSERTION, ch => `^${ch}`)
}

export function unescapeCfiAssertion(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '^') {
      if (i + 1 >= value.length) throw new LocatorValidationError('Invalid EPUB CFI escape')
      out += value[++i]
    } else {
      out += value[i]
    }
  }
  return out
}

export function spineRootCfi(spineIndex: number): string {
  if (!Number.isSafeInteger(spineIndex) || spineIndex < 0) {
    throw new LocatorValidationError('Invalid EPUB spine index')
  }
  return `epubcfi(/6/${(spineIndex + 1) * 2}!/4)`
}

export function formatEpubCfi(spec: {
  readonly spineIndex: number
  readonly spineId?: string | null
  readonly elementSteps?: readonly number[]
  readonly elementId?: string | null
  readonly textStep?: number | null
  readonly charOffset?: number | null
}): string {
  if (!Number.isSafeInteger(spec.spineIndex) || spec.spineIndex < 0) {
    throw new LocatorValidationError('Invalid EPUB spine index')
  }
  const steps = spec.elementSteps ?? []
  if (steps.length > MAX_CFI_STEPS) throw new LocatorValidationError('EPUB CFI too deep')
  let cfi = `/6/${(spec.spineIndex + 1) * 2}`
  if (spec.spineId) cfi += `[${escapeCfiAssertion(spec.spineId)}]`
  cfi += '!/4'
  for (const step of steps) {
    if (!Number.isSafeInteger(step) || step < 2 || step % 2 !== 0) {
      throw new LocatorValidationError('Invalid EPUB CFI element step')
    }
    cfi += `/${step}`
  }
  if (spec.elementId) cfi += `[${escapeCfiAssertion(spec.elementId)}]`
  if (spec.textStep !== undefined && spec.textStep !== null) {
    if (!Number.isSafeInteger(spec.textStep) || spec.textStep < 1 || spec.textStep % 2 === 0) {
      throw new LocatorValidationError('Invalid EPUB CFI text step')
    }
    cfi += `/${spec.textStep}`
    if (spec.charOffset !== undefined && spec.charOffset !== null) {
      if (!Number.isSafeInteger(spec.charOffset) || spec.charOffset < 0) {
        throw new LocatorValidationError('Invalid EPUB CFI character offset')
      }
      cfi += `:${spec.charOffset}`
    }
  } else if (spec.charOffset !== undefined && spec.charOffset !== null) {
    throw new LocatorValidationError('EPUB CFI character offset requires a text step')
  }
  const result = `epubcfi(${cfi})`
  if (result.length > MAX_CFI_LENGTH) throw new LocatorValidationError('EPUB CFI exceeds maximum length')
  return result
}

function fail(): never {
  throw new LocatorValidationError('Invalid EPUB CFI')
}

function readDigits(input: string, start: number) {
  let pos = start
  while (pos < input.length && input.charCodeAt(pos) >= 48 && input.charCodeAt(pos) <= 57) pos++
  if (pos === start || (pos - start > 1 && input[start] === '0')) fail()
  const value = Number.parseInt(input.slice(start, pos), 10)
  if (!Number.isSafeInteger(value)) fail()
  return { value, next: pos }
}

function readAssertion(input: string, start: number) {
  let pos = start + 1
  let raw = ''
  while (pos < input.length) {
    const ch = input[pos]
    if (ch === '^') {
      if (pos + 1 >= input.length) fail()
      raw += ch + input[pos + 1]
      pos += 2
      continue
    }
    if (ch === ']') {
      if (!raw) fail()
      return { id: unescapeCfiAssertion(raw), next: pos + 1 }
    }
    if (ch === '[' || ch === ',' || ch === ';') fail()
    raw += ch
    pos++
  }
  return fail()
}

export function parseEpubCfi(cfi: string): ParsedEpubCfi {
  if (typeof cfi !== 'string' || cfi.length > MAX_CFI_LENGTH || !cfi.startsWith('epubcfi(') || !cfi.endsWith(')')) {
    fail()
  }
  const inner = cfi.slice(8, -1)
  if (!inner.startsWith('/6/')) fail()
  const spineStep = readDigits(inner, 3)
  if (spineStep.value < 2 || spineStep.value % 2 !== 0) fail()
  const spineIndex = spineStep.value / 2 - 1
  let pos = spineStep.next
  let spineId: string | null = null
  if (inner[pos] === '[') {
    const parsed = readAssertion(inner, pos)
    spineId = parsed.id
    pos = parsed.next
  }
  if (pos === inner.length) {
    return Object.freeze({ spineIndex, spineId, elementSteps: Object.freeze([]), elementId: null, textStep: null, charOffset: null })
  }
  if (!inner.startsWith('!/4', pos)) fail()
  pos += 3
  let elementId: string | null = null
  if (inner[pos] === '[') {
    const parsed = readAssertion(inner, pos)
    elementId = parsed.id
    pos = parsed.next
  }
  const elementSteps: number[] = []
  let textStep: number | null = null
  let charOffset: number | null = null

  while (pos < inner.length) {
    if (inner[pos] === ':') {
      if (textStep === null || charOffset !== null) fail()
      const parsed = readDigits(inner, pos + 1)
      charOffset = parsed.value
      pos = parsed.next
      if (pos !== inner.length) fail()
      break
    }
    if (inner[pos] !== '/' || textStep !== null) fail()
    const step = readDigits(inner, pos + 1)
    pos = step.next
    if (step.value < 1) fail()
    if (step.value % 2 === 1) {
      textStep = step.value
      if (inner[pos] === '[') fail()
    } else {
      if (elementSteps.length >= MAX_CFI_STEPS) fail()
      elementSteps.push(step.value)
      elementId = null
      if (inner[pos] === '[') {
        const parsed = readAssertion(inner, pos)
        elementId = parsed.id
        pos = parsed.next
      }
    }
  }

  return Object.freeze({
    spineIndex,
    spineId,
    elementSteps: Object.freeze(elementSteps),
    elementId,
    textStep,
    charOffset,
  })
}
