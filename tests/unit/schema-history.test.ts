// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { migrationChecksum, migrationSetHash } from '../../src/main/db/migrations'
import { DATABASE_MIGRATIONS } from '../../src/main/db/schema'
import { legacyMigrationSchemaVersion } from '../../src/main/db/schema-history'

describe('F01-05A 不可变迁移历史前缀', () => {
  it('v1/v2 的 SQL checksum 和旧完成证明摘要保持原值', () => {
    expect(DATABASE_MIGRATIONS.slice(0, 2).map(migrationChecksum)).toEqual([
      '56cb2a661a3c859709418a5081079969fa5523cdb2b69362ede290950ba38af3',
      'b4ebadd67a74eef0814552353c4bae3a69e744f8a5e7276ad9fd3731c070957d',
    ])
    expect(migrationSetHash(DATABASE_MIGRATIONS.slice(0, 2))).toBe('83d005153dba6ba9c828ab4e5774e7b5a4201ed84892751f2a3f95bc2cc3c602')
  })

  it('只接受开始有完成证明的 v2 以及精确已知后继前缀', () => {
    expect(legacyMigrationSchemaVersion(migrationSetHash(DATABASE_MIGRATIONS.slice(0, 1)))).toBeNull()
    for (let version = 2; version <= DATABASE_MIGRATIONS.length; version += 1) {
      expect(legacyMigrationSchemaVersion(migrationSetHash(DATABASE_MIGRATIONS.slice(0, version)))).toBe(version)
    }
  })

  it.each([undefined, null, 2, {}, [], '', 'f'.repeat(64), '83D005153DBA6BA9C828AB4E5774E7B5A4201ED84892751F2A3F95BC2CC3C602'])('拒绝未知或不规范摘要 %j', (hash) => {
    expect(legacyMigrationSchemaVersion(hash)).toBeNull()
  })

  it('修改 SQL、名称、顺序或追加未知未来迁移都不是可兼容的旧版本', () => {
    const prefix = DATABASE_MIGRATIONS.slice(0, 2)
    const changed = [
      [{ ...prefix[0], sql: prefix[0].sql + '\nSELECT 1;' }, prefix[1]],
      [prefix[0], { ...prefix[1], name: 'different' }],
      [...prefix].reverse(),
      [...DATABASE_MIGRATIONS, { version: 4, name: 'unknown', sql: 'SELECT 1;' }],
    ]
    for (const migrations of changed) expect(legacyMigrationSchemaVersion(migrationSetHash(migrations))).toBeNull()
  })
})
