// The shared PAC resolver evaluates JavaScript synchronously in QuickJS.
// A request owns this worker so cancellation cannot block the extension host
// or interrupt another request.
const { parentPort, workerData } = require('worker_threads');
const { getPacResolver } = require('@usebruno/requests');
if (typeof getPacResolver !== 'function') {
  throw new Error('PAC resolver API is unavailable');
}

async function resolve() {
  const { script, requestUrl } = workerData;
  // The shared resolver reads its input through Axios (including data URLs).
  // Supply cached text inline, without another network fetch or temporary file.
  const pacSource = 'data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(script, 'utf8').toString('base64');
  let resolver;
  try {
    resolver = await getPacResolver({ pacSource });
  } catch {
    parentPort.postMessage({ kind: 'initialization-failed' });

    return;
  }
  try {
    const directives = await resolver.resolve(requestUrl);
    // Return only the selected directive, without constructing a proxy agent.
    parentPort.postMessage({ kind: 'directive', directive: directives?.[0] || null });
  } catch {
    // Per-URL resolution failure keeps the initialized script in the cache.
    parentPort.postMessage({ kind: 'resolution-failed' });
  }
}

void resolve();
