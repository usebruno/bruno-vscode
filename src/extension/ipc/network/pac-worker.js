// The shared PAC resolver evaluates JavaScript synchronously in QuickJS.
// A request owns this worker so cancellation cannot block the extension host
// or interrupt another request.
const { parentPort, workerData } = require('worker_threads');
const dns = require('dns');
const os = require('os');
const { isPacResourceError } = require('./pac-resource-error.js');

// The pinned PAC helpers intentionally swallow DNS lookup failures. Observe
// the native callback before the helper consumes it. This worker owns one
// evaluation only; never modify DNS behavior on the extension host.
let resourceCode;
const recordResourceFailure = (error) => {
  const code = error?.code === 'ERR_SYSTEM_ERROR' ? error.info?.code : error?.code;
  if (isPacResourceError({ code }) || code === 'EAI_AGAIN') {
    resourceCode ??= code;
  }
};
const lookup = dns.lookup;
dns.lookup = function (...args) {
  const callback = args[args.length - 1];
  if (typeof callback === 'function') {
    args[args.length - 1] = function (error, ...results) {
      recordResourceFailure(error);
      return Reflect.apply(callback, this, [error, ...results]);
    };
  }
  try {
    return Reflect.apply(lookup, this, args);
  } catch (error) {
    recordResourceFailure(error);
    throw error;
  }
};
// Bruno's PAC wrapper supplies its own myIpAddress implementation using
// os.networkInterfaces, rather than the default resolver's TCP probe.
// Preserve native errors before the QuickJS boundary can erase their codes.
const networkInterfaces = os.networkInterfaces;
os.networkInterfaces = function (...args) {
  try {
    return Reflect.apply(networkInterfaces, this, args);
  } catch (error) {
    recordResourceFailure(error);
    throw error;
  }
};
const { getPacResolver } = require('@usebruno/requests');
if (typeof getPacResolver !== 'function') {
  throw new Error('PAC resolver API is unavailable');
}

// QuickJS reports allocation failures as plain InternalError objects.
// Do not pass error messages or arbitrary script objects across the boundary.
function failureCode(error) {
  if (error instanceof WebAssembly.RuntimeError) {
    return 'ERR_WORKER_INIT_FAILED';
  }
  if (error?.name === 'InternalError' && error.message === 'out of memory') {
    return 'ENOMEM';
  }

  return typeof error?.code === 'string' ? error.code : undefined;
}

async function resolve() {
  const { script, requestUrl } = workerData;
  // The shared resolver reads its input through Axios (including data URLs).
  // Supply cached text inline, without another network fetch or temporary file.
  const pacSource = 'data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(script, 'utf8').toString('base64');
  let resolver;
  try {
    resolver = await getPacResolver({ pacSource });
  } catch (error) {
    // Emscripten wraps WASM loader failures (including descriptor
    // exhaustion) in RuntimeError, dropping the OS code. An unavailable
    // engine says nothing about the cached script or the selected route.
    parentPort.postMessage({ kind: 'initialization-failed', code: resourceCode || failureCode(error) });

    return;
  }
  try {
    const directives = await resolver.resolve(requestUrl);
    // Return only the selected directive, without constructing a proxy agent.
    if (resourceCode) {
      parentPort.postMessage({ kind: 'resolution-failed', code: resourceCode });

      return;
    }
    parentPort.postMessage({ kind: 'directive', directive: directives?.[0] || null });
  } catch (error) {
    // Per-URL resolution failure keeps the initialized script in the cache.
    parentPort.postMessage({ kind: 'resolution-failed', code: resourceCode || failureCode(error) });
  }
}

void resolve().finally(() => {
  dns.lookup = lookup;
  os.networkInterfaces = networkInterfaces;
});
