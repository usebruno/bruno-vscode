import { CanceledError, type AxiosRequestConfig } from 'axios';
import type { ClientRequest } from 'http';

type RequestSignal = AxiosRequestConfig['signal'];

// Agent-base calls connect asynchronously, before ClientRequest receives its socket.
// Keep the signal request-scoped even when the agent is shared by several requests.
export const pendingConnectionSignals = new WeakMap<ClientRequest, AbortSignal>();

/** Cancel only the caller's wait; the shared work may still be needed by another request. */
export const waitForProxyResolution = <T>(work: () => Promise<T>, signal: RequestSignal): Promise<T> => {
  if (!signal) return work();
  if (signal.aborted) return Promise.reject(new CanceledError());

  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener?.('abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(new CanceledError());
    };
    signal.addEventListener?.('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    // Always observe the work's settlement, including a late rejection after cancellation.
    Promise.resolve().then(() => {
      if (signal.aborted) throw new CanceledError();
      return work();
    }).then((value) => {
      cleanup();
      if (signal.aborted) reject(new CanceledError());
      else resolve(value);
    }, (error) => {
      cleanup();
      reject(error);
    });
  });
};
