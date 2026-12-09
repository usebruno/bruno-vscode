// The shared PAC resolver evaluates JavaScript synchronously in QuickJS.
// A request owns this worker so cancellation cannot block the extension host
// or interrupt another request.
const { parentPort, workerData } = require('worker_threads');
const { getPacResolver } = require('@usebruno/requests');
if (typeof getPacResolver !== 'function') {
  throw new Error('PAC resolver API is unavailable');
}

async function resolve() {
  try {
    const { script, requestUrl } = workerData;
    // The shared resolver reads its input through Axios (including data URLs).
    // Supply the cached script inline: no second network fetch, temporary file,
    // or duplicate implementation of the shared QuickJS/PAC evaluator.
    const pacSource = 'data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(script, 'utf8').toString('base64');
    const resolver = await getPacResolver({ pacSource });
    const directives = await resolver.resolve(requestUrl);
    // Return only the selected directive, without constructing a proxy agent.
    parentPort.postMessage(directives?.[0] || null);
  } catch {
    // Preserve the shared resolver's ordinary PAC failure -> DIRECT policy.
    parentPort.postMessage(null);
  }
}

void resolve();
