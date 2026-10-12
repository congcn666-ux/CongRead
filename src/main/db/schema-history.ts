import { migrationSetHash } from './migrations'
import { DATABASE_MIGRATIONS } from './schema'

/** Completion proofs started at v2. Accept only exact, locally known prefixes. */
export function legacyMigrationSchemaVersion(hash: unknown): number | null {
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return null
  for (let version = 2; version <= DATABASE_MIGRATIONS.length; version += 1) {
    if (hash === migrationSetHash(DATABASE_MIGRATIONS.slice(0, version))) return version
  }
  return null
}
