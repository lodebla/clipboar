const { parentPort } = require('node:worker_threads');
const worker = require('tesseract.js/src/worker-script');
const cache = require('tesseract.js/src/worker-script/node/cache');
const gunzip = require('tesseract.js/src/worker-script/node/gunzip');
worker.setAdapter({
  fetch: globalThis.fetch,
  getCore: async () => require('./tesseract-core-lstm.cjs'),
  gunzip,
  ...cache,
});
parentPort.on('message', packet => worker.dispatchHandlers(packet, value => parentPort.postMessage(value)));
