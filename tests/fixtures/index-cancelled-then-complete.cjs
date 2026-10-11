const { parentPort } = require('node:worker_threads')
parentPort.postMessage({ type: 'cancelled' })
parentPort.postMessage({ type: 'complete' })
parentPort.close()
