// Keep a real SQLite handle open in the query/status worker until the integration test releases it.
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { BroadcastChannel, workerData } = require('node:worker_threads')
const database = new DatabaseSync(workerData.filename, { readOnly: true })
database.prepare('SELECT book_id FROM search_books').get()
const channel = new BroadcastChannel(workerData.filename)
channel.onmessage = () => {
  database.close()
  channel.close()
  require(path.resolve('.vite/test-search-service/query.cjs'))
}
channel.postMessage('opened')
