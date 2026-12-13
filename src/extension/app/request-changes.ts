import { isTimeoutProbeBusy } from '../utils/timeout-probe-queue';

const MAX_RETRY_PATHS = 32;
const MAX_RETRIES = 3;

/** Keep only paths while waiting for recovery capacity. A retry rereads the file. */
export const createRequestChanges = (
  read: (pathname: string, current: () => boolean) => Promise<void>,
  afterPending: () => Promise<void>,
  reportSaturation: () => void
) => {
  const active = new Map<string, symbol>();
  const waiting = new Map<string, number>();
  let draining = false;
  let reported = false;
  let disposed = false;

  const invalidate = (pathname: string) => {
    active.delete(pathname);
    waiting.delete(pathname);
  };

  const run = async (pathname: string, attempts: number): Promise<void> => {
    const token = Symbol();
    active.set(pathname, token);
    const current = () => active.get(pathname) === token;
    try {
      await read(pathname, current);
    } catch (error) {
      if (!current()) {
        return;
      }
      if (!isTimeoutProbeBusy(error)) {
        console.error('Error handling request file change:', error);
      } else if (attempts < MAX_RETRIES && waiting.size < MAX_RETRY_PATHS) {
        waiting.set(pathname, attempts + 1);
        void drain();
      } else if (!reported) {
        // Report once per burst. Do not retain another unbounded list of
        // paths or replace a good draft with a failed parse.
        reported = true;
        reportSaturation();
      }
    } finally {
      if (current()) {
        active.delete(pathname);
      }
    }
  };

  const drain = async () => {
    if (draining) {
      return;
    }
    draining = true;
    try {
      while (waiting.size) {
        await afterPending();
        const next = waiting.entries().next();
        if (!next.done) {
          const [pathname, attempts] = next.value;
          waiting.delete(pathname);
          await run(pathname, attempts);
        }
      }
    } finally {
      draining = false;
      reported = false;
    }
  };

  return {
    change: async (pathname: string) => {
      if (!disposed && !waiting.has(pathname)) {
        await run(pathname, 0);
      }
    },
    invalidate,
    dispose: () => {
      disposed = true;
      waiting.clear();
      active.clear();
    }
  };
};
