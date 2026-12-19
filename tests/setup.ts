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

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

