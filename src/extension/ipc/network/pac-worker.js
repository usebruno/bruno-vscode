// The shared PAC resolver evaluates JavaScript synchronously in QuickJS.
// A request owns this worker so cancellation cannot block the extension host
// or interrupt another request.
const { parentPort, workerData } = require('worker_threads');
const { getPacResolver } = require('@usebruno/requests');
if (typeof getPacResolver !== 'function') throw new Error('PAC resolver API is unavailable');

async function resolve() {
  try {
    const { pacSource, requestUrl, tlsOptions } = workerData;
    const resolver = await getPacResolver({ pacSource, httpsAgentRequestFields: tlsOptions });
    const directives = await resolver.resolve(requestUrl);
    // Return only the selected directive, without constructing a proxy agent.
    parentPort.postMessage(directives?.[0] || null);
  } catch {
    // Preserve the shared resolver's ordinary PAC failure -> DIRECT policy.
    parentPort.postMessage(null);
  }
}

void resolve();
