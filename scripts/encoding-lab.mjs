import { createRequire } from 'node:module'
import path from 'node:path'
import { build } from 'vite'

export const binary = path.resolve('tests/performance/native/target/release/encoding_lab.node')

export async function buildLab() {
  const outDir = path.resolve('.vite/encoding-benchmark')
  await build({ configFile: false, logLevel: 'silent', build: {
    ssr: path.resolve('tests/performance/encoding-benchmark.ts'), outDir, emptyOutDir: true,
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'worker.cjs' } },
  } })
  const file = path.join(outDir, 'worker.cjs')
  const { encodingSample } = createRequire(import.meta.url)(file)
  return { file, encodingSample }
}
