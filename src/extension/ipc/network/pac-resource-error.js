// Shared across the host and the isolated PAC worker.
const resourceCodes = new Set([
  'EMFILE', 'ENFILE', 'ENOMEM', 'EAI_MEMORY', 'EAGAIN', 'ENOBUFS',
  'EADDRNOTAVAIL', 'EBUSY', 'ERR_WORKER_INIT_FAILED', 'ERR_WORKER_OUT_OF_MEMORY'
]);

const hasErrorCode = (error, codes) => {
  // Axios can wrap Node's aggregate connection error, whose first address
  // failure is not necessarily the resource failure. Handle cycles too.
  const pending = [error];
  const seen = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (codes.has(current.code)) {
      return true;
    }
    pending.push(current.cause);
    if (Array.isArray(current.errors)) {
      for (const child of current.errors) {
        pending.push(child);
      }
    }
  }

  return false;
};

const isPacResourceError = (error) => hasErrorCode(error, resourceCodes);
const timeoutCodes = new Set(['ETIMEDOUT', 'ECONNABORTED']);
const isPacTimeoutError = (error) => hasErrorCode(error, timeoutCodes);

module.exports = { isPacResourceError, isPacTimeoutError };
