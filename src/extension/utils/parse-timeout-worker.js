const { parentPort } = require('worker_threads');
const { hasExplicitZeroTimeout } = require('./parse-timeout-probe.js');

parentPort.on('message', ({ source, format }) => {
  try {
    parentPort.postMessage({ explicitZero: hasExplicitZeroTimeout(source, format) });
  } catch (error) {
    parentPort.postMessage({ error: error instanceof Error ? error.message : 'Timeout recovery failed' });
  }
});
