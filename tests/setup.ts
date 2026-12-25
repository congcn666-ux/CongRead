import '@testing-library/jest-dom/vitest'
import { realpathSync } from 'node:fs'
import os from 'node:os'
import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

if (process.platform === 'win32') {
  const canonicalTemp = realpathSync.native(os.tmpdir())
  process.env.TEMP = canonicalTemp
  process.env.TMP = canonicalTemp
}

if (typeof document !== 'undefined') {
  document.documentElement.dataset.systemLocale = 'zh-CN'
  document.documentElement.lang = 'zh-CN'
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (typeof document !== 'undefined') {
    delete document.documentElement.dataset.language
    document.documentElement.dataset.systemLocale = 'zh-CN'
    document.documentElement.lang = 'zh-CN'
  }
})

