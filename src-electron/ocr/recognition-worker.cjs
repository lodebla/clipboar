const { parentPort } = require('node:worker_threads');
const path = require('node:path');
const { createWorker, OEM } = require('tesseract.js');
let engine;
let retryAfter = 0;
parentPort.on('message', async image => {
  try {
  if (image === null) {
    if (engine) await engine.then(worker => worker.terminate()).catch(() => {});
    engine = undefined;
    parentPort.postMessage({ stopped: true });
    return;
  }
    if (Date.now() < retryAfter) throw new Error('OCR_BACKOFF');
    engine ??= createWorker('ita+eng', OEM.LSTM_ONLY, {
      workerPath: path.join(__dirname, 'tesseract-worker.cjs'),
      langPath: __dirname, cacheMethod: 'none', gzip: true,
      logging: false, errorHandler: () => {},
    }).catch(() => {
      engine = undefined;
      retryAfter = Date.now() + 1000;
      throw new Error('OCR_FAILED');
    });
    const worker = await engine;
    const result = await worker.recognize(image, {}, { text: true });
    parentPort.postMessage({ text: result.data.text });
  } catch {
    parentPort.postMessage({ error: true });
  }
});
