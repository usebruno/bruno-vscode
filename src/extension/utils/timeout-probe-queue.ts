// Bound the exceptional timeout-recovery lane, not the shared parser.
// Account for UTF-16 source storage; allow one oversized document alone
// instead of rejecting a large request solely because of its size.
const MAX_PENDING_PROBES = 8;
const MAX_PENDING_SOURCE_BYTES = 32 * 1024 * 1024;
const BUSY_CODE = 'BRUNO_TIMEOUT_PROBE_BUSY';

export const isTimeoutProbeBusy = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === BUSY_CODE;

export const createTimeoutProbeQueue = () => {
  let pending = 0;
  let pendingBytes = 0;
  let tail: Promise<void> = Promise.resolve();

  const enqueue = <T>(source: string, work: () => Promise<T>): Promise<T> => {
    const bytes = source.length * 2;
    if (pending >= MAX_PENDING_PROBES || (pending > 0 && pendingBytes + bytes > MAX_PENDING_SOURCE_BYTES)) {
      return Promise.reject(Object.assign(new Error('Timeout recovery is busy; retry loading the request'), { code: BUSY_CODE }));
    }
    pending++;
    pendingBytes += bytes;
    const result = tail.then(work).finally(() => {
      pending--;
      pendingBytes -= bytes;
    });
    tail = result.then((): void => {}, (): void => {});

    return result;
  };

  // Capture the current tail. Later arrivals must not starve watcher retries.
  return { enqueue, afterPending: () => tail };
};
