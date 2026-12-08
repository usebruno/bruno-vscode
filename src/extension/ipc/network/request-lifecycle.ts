import { AxiosError, CanceledError, type AxiosRequestConfig } from 'axios';
import type { ClientRequest } from 'http';

type RequestSignal = AxiosRequestConfig['signal'];

export type TimeoutPolicy = Pick<AxiosRequestConfig, 'timeoutErrorMessage' | 'transitional'>;

export interface RequestDeadline {
  expiresAt: number;
  timeout: number;
  policy?: TimeoutPolicy;
}

// Use a monotonic clock for budgets; timeline timestamps remain wall-clock time.
export const monotonicNow = (): number => performance.now();

export const createRequestDeadline = (
  timeout: number | undefined, policy?: TimeoutPolicy
): RequestDeadline | undefined =>
  timeout && timeout > 0 ? { expiresAt: monotonicNow() + timeout, timeout, policy } : undefined;

export const requestTimeLeft = (deadline: RequestDeadline): number => deadline.expiresAt - monotonicNow();

export const requestTimeoutError = (timeout: number, policy?: TimeoutPolicy): AxiosError =>
  new AxiosError(
    policy?.timeoutErrorMessage || `timeout of ${timeout}ms exceeded`,
    policy?.transitional?.clarifyTimeoutError ? AxiosError.ETIMEDOUT : AxiosError.ECONNABORTED
  );

export const remainingRequestTime = (deadline: RequestDeadline): number => {
  const remaining = requestTimeLeft(deadline);
  if (remaining <= 0) throw requestTimeoutError(deadline.timeout, deadline.policy);
  return remaining;
};

// Agent-base calls connect asynchronously, before ClientRequest receives its socket.
// Keep the signal request-scoped even when the agent is shared by several requests.
export const pendingProxyConnections = new WeakMap<ClientRequest, { signal: AbortSignal; onStart: () => void }>();

/** Bound only the caller's wait; shared discovery may still be needed by another request. */
export const waitForProxyResolution = <T>(
  work: () => Promise<T>, signal: RequestSignal, deadline?: RequestDeadline
): Promise<T> => {
  if (signal?.aborted) return Promise.reject(new CanceledError());
  if (!signal && !deadline) return work();

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new CanceledError());
    };
    if (deadline) {
      const remaining = remainingRequestTime(deadline);
      timer = setTimeout(() => {
        cleanup();
        reject(requestTimeoutError(deadline.timeout, deadline.policy));
      }, remaining);
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    // Always observe the work's settlement, including a late rejection after cancellation.
    Promise.resolve().then(() => {
      if (!settled) return work();
    }).then((value) => {
      if (settled) return;
      cleanup();
      if (signal?.aborted) reject(new CanceledError());
      else if (deadline && requestTimeLeft(deadline) <= 0) reject(requestTimeoutError(deadline.timeout, deadline.policy));
      else resolve(value as T);
    }, (error) => {
      if (settled) return;
      cleanup();
      reject(error);
    });
  });
};
