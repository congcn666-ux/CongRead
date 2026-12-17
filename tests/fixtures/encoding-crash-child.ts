import { existsSync } from 'node:fs'
import path from 'node:path'
import { DatabaseConnection } from '../../src/main/db/connection'
import { createSqliteRepositoryContext } from '../../src/main/db/repositories'
import { switchEncoding } from '../../src/main/services/encoding-switch'

const [, filename, root, id, stage] = process.argv
const connection = new DatabaseConnection(path.join(root, 'test.sqlite')).open()
const db = createSqliteRepositoryContext(connection)
const sqlite = connection.database
const exec = sqlite.exec.bind(sqlite)
const intent = path.join(root, 'search-cache', id + '.sqlite.encoding')

// Earlier read transactions also COMMIT. Only interrupt the transaction that published the files.
sqlite.exec = sql => {
  if (sql !== 'COMMIT' || !existsSync(intent)) return exec(sql)
  if (stage === 'before') process.exit(71)
  exec(sql)
  if (stage === 'after') process.exit(72)
}

void switchEncoding(root, db, path.dirname(filename), id, 'utf-8', new AbortController().signal)
  .then(result => { throw new Error('未触发崩溃点：' + result.state) })
