// @vitest-environment node
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseConnection } from '../../src/main/db/connection'
import {
  recoverLegacyMigration,
  retryLegacyMigration,
} from '../../src/main/db/legacy-migration-recovery'
import {
  migrateLegacyStorage,
  type LegacyMigrationOptions,
} from '../../src/main/db/legacy-migration'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import type { Book } from '../../src/shared/models'
import { calculatePercentage } from '../../src/shared/models'

const roots: string[] = []
const now = '2026-09-05T13:00:00.000Z'
const firstRun = 'a'.repeat(32)
const secondRun = 'b'.repeat(32)
let root: string
let childBuildRoot: string

beforeAll(async () => {
  childBuildRoot = await mkdtemp(path.join(os.tmpdir(), 'congread-migration-child-build-'))
  const compiler = path.join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc')
  const compiled = spawnSync(process.execPath, [
    compiler,
    '--ignoreConfig',
    '--outDir', childBuildRoot,
    '--module', 'NodeNext',
    '--moduleResolution', 'NodeNext',
    '--target', 'ES2022',
    '--types', 'node',
    '--esModuleInterop', 'true',
    '--skipLibCheck', 'true',
    '--declaration', 'false',
    '--sourceMap', 'false',
    'src/main/db/legacy-migration.ts',
  ], { cwd: process.cwd(), encoding: 'utf8' })
  if (compiled.status !== 0) throw new Error('failed to compile migration crash harness')
})

afterAll(async () => {
  await rm(childBuildRoot, { recursive: true, force: true })
})

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'congread-recovery-'))
  roots.push(root)
})

afterEach(async () => {
  await Promise.all(roots.splice(0).map((candidate) => rm(candidate, { recursive: true, force: true })))
})

function migrationOptions(runId = firstRun): LegacyMigrationOptions {
  return { createRunId: () => runId, now: () => now }
}

function named(runId: string, suffix: string): string {
  return path.join(root, 'congread-migration-' + runId + '.' + suffix)
}

async function runActualMigrationCrash(stage: 'transaction' | 'afterMarker' | 'afterDatabasePublish') {
  const runner = path.join(root, 'migration-crash-runner.cjs')
  const migrationModule = path.join(childBuildRoot, 'main', 'db', 'legacy-migration.js')
  await writeFile(runner, [
    "const {migrateLegacyStorage}=require(" + JSON.stringify(migrationModule) + ");",
    "const root=process.argv[2]; const stage=process.argv[3]; const runId=process.argv[4];",
    "migrateLegacyStorage(root,{createRunId:()=>runId,now:()=>'" + now + "',",
    "afterImportedBook:stage==='transaction'?()=>process.abort():undefined,",
    "onStage:(value)=>{if(value===stage)process.exit(47)}})",
    ".then(()=>process.exit(0),()=>process.exit(91));",
  ].join(''), 'utf8')
  return spawnSync(process.execPath, [runner, root, stage, firstRun], { encoding: 'utf8' })
}

async function absent(filename: string): Promise<void> {
  await expect(lstat(filename)).rejects.toMatchObject({ code: 'ENOENT' })
}

async function writeLegacy(overrides: { missingContent?: boolean; duplicate?: 'id' | 'hash' } = {}): Promise<Book> {
  const content = '第一章\n恢复测试'
  const base: Book = {
    id: '11111111-1111-4111-8111-111111111111',
    title: '长夜',
    originalFileName: '长夜.txt',
    originalPath: 'Z:\\私有\\长夜.txt',
    sourceEncoding: 'utf-8',
    contentHash: createHash('sha256').update(content).digest('hex'),
    contentLength: content.length,
    importedAt: '2026-09-01T00:00:00.000Z',
    lastReadAt: null,
    progress: {
      anchorOffset: 1,
      percentage: calculatePercentage(1, content.length),
      updatedAt: null,
    },
  }
  const books = [base]
  if (overrides.duplicate) {
    books.push({
      ...base,
      id: overrides.duplicate === 'id' ? base.id : '22222222-2222-4222-8222-222222222222',
      contentHash: overrides.duplicate === 'hash' ? base.contentHash : 'f'.repeat(64),
    })
  }
  for (const book of books) {
    await mkdir(path.join(root, 'books', book.id), { recursive: true })
    if (!overrides.missingContent) {
      await writeFile(path.join(root, 'books', book.id, 'content.txt'), content, 'utf8')
    }
  }
  await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books }), 'utf8')
  await writeFile(path.join(root, 'settings.json'), JSON.stringify({ schemaVersion: 1, reader: { fontSize: 23 } }), 'utf8')
  return base
}

describe('DB-08 失败恢复与安全重试', () => {
  it.each([
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
    [true, true, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
  ])('空书架组合 library=%s books=%s settings=%s 可迁移', async (library, books, settings) => {
    if (library) await writeFile(path.join(root, 'library.json'), JSON.stringify({ schemaVersion: 1, books: [] }), 'utf8')
    if (books) {
      await mkdir(path.join(root, 'books'))
      await mkdir(path.join(root, 'books', 'orphan'))
      await writeFile(path.join(root, 'books', 'orphan', 'content.txt'), '孤儿', 'utf8')
    }
    if (settings) {
      await writeFile(path.join(root, 'settings.json'), JSON.stringify({ schemaVersion: 1, reader: { fontSize: 21 } }), 'utf8')
    }
    const result = await migrateLegacyStorage(root, migrationOptions())
    expect(result.status).toBe('migrated')
    expect((await lstat(path.join(root, 'congread.sqlite'))).isFile()).toBe(true)
  })

  it.each(['json', 'content', 'id', 'hash'] as const)(
    '%s 损坏时正式库不存在且旧文件不被协调器改写',
    async (kind) => {
      if (kind === 'json') {
        await writeFile(path.join(root, 'library.json'), '{broken', 'utf8')
      } else {
        await writeLegacy({
          missingContent: kind === 'content',
          duplicate: kind === 'id' || kind === 'hash' ? kind : undefined,
        })
      }
      const before = await readdir(root)
      let failure: unknown
      try {
        await migrateLegacyStorage(root, migrationOptions())
      } catch (error) {
        failure = error
      }
      expect(failure).toMatchObject({ code: 'STORAGE_FAILED' })
      expect((failure as Error).message).not.toContain(root)
      expect((failure as Error).message).not.toContain('broken')
      await absent(path.join(root, 'congread.sqlite'))
      expect(await readdir(root)).toEqual(before)
      await rm(path.join(root, 'books'), { recursive: true, force: true })
      await rm(path.join(root, 'library.json'), { force: true })
      await rm(path.join(root, 'settings.json'), { force: true })
      await writeLegacy()
      expect((await migrateLegacyStorage(root, migrationOptions(secondRun))).status).toBe('migrated')
    },
  )

  it('未知锁即使调用方声称过期也保守 BUSY 且不删除', async () => {
    const lock = path.join(root, 'congread-migration.lock')
    await writeFile(lock, 'unknown lock', 'utf8')
    const result = await recoverLegacyMigration(root, { confirmStaleLock: () => true })
    expect(result.status).toBe('busy')
    expect(await readFile(lock, 'utf8')).toBe('unknown lock')
  })

  it('正式库存在时遇到活跃锁仍保守 BUSY，不触碰可信产物', async () => {
    await writeLegacy()
    await migrateLegacyStorage(root, migrationOptions())
    const lock = path.join(root, 'congread-migration.lock')
    const lockBytes = JSON.stringify({ lockVersion: 1, runId: secondRun, pid: process.pid, createdAt: now })
    await writeFile(lock, lockBytes, 'utf8')
    const finalBefore = await readFile(path.join(root, 'congread.sqlite'))
    expect((await recoverLegacyMigration(root)).status).toBe('busy')
    expect((await recoverLegacyMigration(root, { confirmStaleLock: () => true })).status).toBe('busy')
    expect(await readFile(lock, 'utf8')).toBe(lockBytes)
    expect(await readFile(path.join(root, 'congread.sqlite'))).toEqual(finalBefore)
    expect((await lstat(named(firstRun, 'marker.complete.json'))).isFile()).toBe(true)
  })

  it.each([
    ['transaction', 'retryable'],
    ['afterMarker', 'retryable'],
    ['afterDatabasePublish', 'recovered'],
  ] as const)('真实迁移子进程在 %s 阶段退出后进入 %s 安全状态', async (stage, expectedStatus) => {
    await writeLegacy()
    const child = await runActualMigrationCrash(stage)
    expect(child.status).not.toBe(0)
    const recovered = await recoverLegacyMigration(root, {
      confirmStaleLock: (lock) => lock.runId === firstRun && lock.pid === child.pid,
    })
    expect(recovered.status).toBe(expectedStatus)
    await absent(path.join(root, 'congread-migration.lock'))
    if (expectedStatus === 'retryable') {
      expect((await retryLegacyMigration(root, migrationOptions(secondRun))).status).toBe('migrated')
    } else {
      expect((await lstat(path.join(root, 'congread.sqlite'))).isFile()).toBe(true)
      expect((await lstat(named(firstRun, 'marker.complete.json'))).isFile()).toBe(true)
    }
  })

  it('真实子进程退出留下的严格锁只有显式确认后才回收，孤立产物保留并可新 run 重试', async () => {
    const crashedRun = 'c'.repeat(32)
    const script = [
      "const fs=require('node:fs'); const path=require('node:path');",
      "const {DatabaseSync}=require('node:sqlite');",
      "const root=process.argv[1]; const run='" + crashedRun + "';",
      "fs.writeFileSync(path.join(root,'congread-migration.lock'),JSON.stringify({lockVersion:1,runId:run,pid:process.pid,createdAt:'" + now + "'}),{flag:'wx'});",
      "const temp=path.join(root,'congread-migration-'+run+'.temp.sqlite');",
      "const db=new DatabaseSync(temp); db.exec('CREATE TABLE crash(value TEXT); BEGIN IMMEDIATE; INSERT INTO crash VALUES (\\'open transaction\\')');",
      "process.abort();",
    ].join('')
    const child = spawnSync(process.execPath, ['-e', script, root])
    expect(child.status).not.toBe(0)
    const crashedTemp = named(crashedRun, 'temp.sqlite')
    const crashedBytes = await readFile(crashedTemp)
    const crashedSidecars = (await readdir(root)).filter((name) => name.startsWith(path.basename(crashedTemp) + '-'))
    expect((await recoverLegacyMigration(root)).status).toBe('busy')
    const recovered = await recoverLegacyMigration(root, {
      confirmStaleLock: (lock) => lock.runId === crashedRun && lock.pid === child.pid,
    })
    expect(recovered.status).toBe('retryable')
    await absent(path.join(root, 'congread-migration.lock'))
    expect(await readFile(crashedTemp)).toEqual(crashedBytes)
    for (const sidecar of crashedSidecars) expect((await lstat(path.join(root, sidecar))).isFile()).toBe(true)

    const retried = await retryLegacyMigration(root, migrationOptions(secondRun))
    expect('status' in retried && retried.status).toBe('migrated')
    expect(await readFile(crashedTemp)).toEqual(crashedBytes)
    for (const sidecar of crashedSidecars) expect((await lstat(path.join(root, sidecar))).isFile()).toBe(true)
  })

  it('正式库发布后进程退出残留可信 pending/temp 时只验证并补完，不重新导入', async () => {
    const book = await writeLegacy()
    const interrupted = await migrateLegacyStorage(root, {
      ...migrationOptions(),
      onStage: (stage) => {
        if (stage === 'afterDatabasePublish') throw new Error('simulated process stop')
      },
    })
    expect(interrupted.status).toBe('switched_needs_review')
    const finalBefore = await readFile(path.join(root, 'congread.sqlite'))
    const recovered = await recoverLegacyMigration(root)
    expect(recovered).toMatchObject({ status: 'recovered', runId: firstRun })
    expect(await readFile(path.join(root, 'congread.sqlite'))).toEqual(finalBefore)
    await absent(named(firstRun, 'temp.sqlite'))
    await absent(named(firstRun, 'marker.pending.json'))
    expect((await lstat(named(firstRun, 'marker.complete.json'))).isFile()).toBe(true)
    const connection = new DatabaseConnection(path.join(root, 'congread.sqlite')).open()
    try {
      expect(await createSqliteRepositoryContext(connection).library.list()).toEqual([book])
    } finally {
      connection.close()
    }
  })

  it('pending-only 的正式库被合法业务写入或进入 WAL 后拒绝补 complete', async () => {
    await writeLegacy()
    const interrupted = await migrateLegacyStorage(root, {
      ...migrationOptions(),
      onStage: (stage) => {
        if (stage === 'afterDatabasePublish') throw new Error('leave pending')
      },
    })
    expect(interrupted.status).toBe('switched_needs_review')
    const connection = new DatabaseConnection(path.join(root, 'congread.sqlite')).open()
    try {
      const repository = createSqliteRepositoryContext(connection, () => now)
      await repository.settings.update({ fontSize: 26 })
    } finally {
      connection.close()
    }
    expect((await recoverLegacyMigration(root)).status).toBe('needs_review')
    await absent(named(firstRun, 'marker.complete.json'))
  })

  it('complete hard-link 后故障只撤销可信链接，重复恢复可成功补完', async () => {
    await writeLegacy()
    await migrateLegacyStorage(root, {
      ...migrationOptions(),
      onStage: (stage) => {
        if (stage === 'afterDatabasePublish') throw new Error('leave pending')
      },
    })
    const firstRecovery = await recoverLegacyMigration(root, {
      onStage: (stage) => {
        if (stage === 'afterCompleteLink') throw new Error('crash after complete link')
      },
    })
    expect(firstRecovery.status).toBe('needs_review')
    await absent(named(firstRun, 'marker.complete.json'))
    expect((await lstat(named(firstRun, 'marker.pending.json'))).isFile()).toBe(true)
    expect((await recoverLegacyMigration(root)).status).toBe('recovered')
    expect((await lstat(named(firstRun, 'marker.complete.json'))).isFile()).toBe(true)
  })

  it('complete hard-link 后 pending 被同内容换 inode 时撤销 complete 且不删除替换物', async () => {
    await writeLegacy()
    await migrateLegacyStorage(root, {
      ...migrationOptions(),
      onStage: (stage) => {
        if (stage === 'afterDatabasePublish') throw new Error('leave pending')
      },
    })
    const pending = named(firstRun, 'marker.pending.json')
    const pendingBytes = await readFile(pending)
    const result = await recoverLegacyMigration(root, {
      onStage: async (stage) => {
        if (stage !== 'afterCompleteLink') return
        await unlink(pending)
        await writeFile(pending, pendingBytes)
      },
    })
    expect(result.status).toBe('needs_review')
    await absent(named(firstRun, 'marker.complete.json'))
    expect(await readFile(pending)).toEqual(pendingBytes)
  })

  it('超过控制文件上限一个字节时有界拒绝并保留正式库', async () => {
    await writeLegacy()
    await migrateLegacyStorage(root, migrationOptions())
    const final = path.join(root, 'congread.sqlite')
    const finalBefore = await readFile(final)
    const marker = named(firstRun, 'marker.complete.json')
    await unlink(marker)
    await writeFile(marker, Buffer.alloc(16 * 1024 * 1024 + 1, 0x20))

    expect(await recoverLegacyMigration(root)).toMatchObject({
      status: 'needs_review',
      runId: firstRun,
    })
    expect(await readFile(final)).toEqual(finalBefore)
    expect((await lstat(marker)).size).toBe(16 * 1024 * 1024 + 1)
  })

  it('complete 已可信但同名 temp 被替换时保守复核且不删除替换物', async () => {
    await writeLegacy()
    await migrateLegacyStorage(root, migrationOptions())
    const temp = named(firstRun, 'temp.sqlite')
    const replacement = Buffer.from('unowned replacement')
    await writeFile(temp, replacement)

    expect((await recoverLegacyMigration(root)).status).toBe('needs_review')
    expect(await readFile(temp)).toEqual(replacement)
    expect((await lstat(named(firstRun, 'marker.complete.json'))).isFile()).toBe(true)
  })

  it('marker 已发布但可信 temp/pending 清理未完时仅删除有身份和内容证据的链接', async () => {
    await writeLegacy()
    const success = await migrateLegacyStorage(root, migrationOptions())
    expect(success.status).toBe('migrated')
    const final = path.join(root, 'congread.sqlite')
    const complete = named(firstRun, 'marker.complete.json')
    const temp = named(firstRun, 'temp.sqlite')
    const pending = named(firstRun, 'marker.pending.json')
    const script = [
      "const fs=require('node:fs'); const path=require('node:path'); const root=process.argv[1];",
      "fs.linkSync(path.join(root,'congread.sqlite'),path.join(root,'" + path.basename(temp) + "'));",
      "fs.linkSync(path.join(root,'" + path.basename(complete) + "'),path.join(root,'" + path.basename(pending) + "'));",
      "process.exit(31);",
    ].join('')
    const child = spawnSync(process.execPath, ['-e', script, root])
    expect(child.status).toBe(31)
    const recovered = await recoverLegacyMigration(root)
    expect(recovered.status).toBe('ready')
    await absent(temp)
    await absent(pending)
    expect((await lstat(final)).isFile()).toBe(true)
    expect((await lstat(complete)).isFile()).toBe(true)
  })

  it('final 存在但 marker 缺失只报告 needs_review，绝不再次导入覆盖', async () => {
    await writeLegacy()
    await migrateLegacyStorage(root, migrationOptions())
    const final = path.join(root, 'congread.sqlite')
    const before = await readFile(final)
    await unlink(named(firstRun, 'marker.complete.json'))
    const result = await retryLegacyMigration(root, migrationOptions(secondRun))
    expect(result.status).toBe('needs_review')
    expect(await readFile(final)).toEqual(before)
  })

  it('final 缺失但 complete marker 存在时报告 needs_review，不重跑', async () => {
    await writeLegacy()
    await migrateLegacyStorage(root, migrationOptions())
    await unlink(path.join(root, 'congread.sqlite'))
    const result = await retryLegacyMigration(root, migrationOptions(secondRun))
    expect(result.status).toBe('needs_review')
    await absent(path.join(root, 'congread.sqlite'))
  })

  it('正常 WAL 重开并修改业务数据后仍按可信链逻辑验证为 ready', async () => {
    await writeLegacy()
    await migrateLegacyStorage(root, migrationOptions())
    const connection = new DatabaseConnection(path.join(root, 'congread.sqlite')).open()
    try {
      const context = createSqliteRepositoryContext(connection, () => now)
      await context.settings.update({ fontSize: 25 })
    } finally {
      connection.close()
    }
    expect((await recoverLegacyMigration(root)).status).toBe('ready')
  })

  it('重复运行返回 ready，并发运行仅允许一个 run 发布正式库', async () => {
    await writeLegacy()
    await migrateLegacyStorage(root, migrationOptions())
    expect((await retryLegacyMigration(root, migrationOptions(secondRun))).status).toBe('ready')

    const otherRoot = await mkdtemp(path.join(os.tmpdir(), 'congread-recovery-concurrent-'))
    roots.push(otherRoot)
    const outcomes = await Promise.allSettled([
      migrateLegacyStorage(otherRoot, { ...migrationOptions(firstRun) }),
      migrateLegacyStorage(otherRoot, { ...migrationOptions(secondRun) }),
    ])
    expect(outcomes.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
    expect(outcomes.filter((item) => item.status === 'rejected')).toHaveLength(1)
    expect((await lstat(path.join(otherRoot, 'congread.sqlite'))).isFile()).toBe(true)
  })
})
