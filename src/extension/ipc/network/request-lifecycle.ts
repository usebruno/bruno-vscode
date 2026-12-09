import { AxiosError, CanceledError, type AxiosRequestConfig } from 'axios';
import { ClientRequest, type IncomingMessage } from 'http';
import type { NetworkLogEntry } from '@bruno-types';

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
  if (remaining <= 0) {
    throw requestTimeoutError(deadline.timeout, deadline.policy);
  }

  return remaining;
};

// Agent-base calls connect asynchronously, before ClientRequest receives its socket.
// Keep the signal request-scoped even when the agent is shared by several requests.
export const pendingProxyConnections = new WeakMap<ClientRequest, { signal: AbortSignal; onStart: () => void }>();

/** Bound only the caller's wait; shared discovery may still be needed by another request. */
export const waitForProxyResolution = <T>(
  work: () => Promise<T>, signal: RequestSignal, deadline?: RequestDeadline
): Promise<T> => {
  if (signal?.aborted) {
    return Promise.reject(new CanceledError());
  }
  if (!signal && !deadline) {
    return work();
  }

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
      if (!settled) {
        return work();
      }
    }).then((value) => {
      if (settled) {
        return;
      }
      cleanup();
      if (signal?.aborted) {
        reject(new CanceledError());
      } else if (deadline && requestTimeLeft(deadline) <= 0) {
        reject(requestTimeoutError(deadline.timeout, deadline.policy));
      } else {
        resolve(value as T);
      }
    }, (error) => {
      if (settled) {
        return;
      }
      cleanup();
      reject(error);
    });
  });
};

// HTTP can finish receiving the response before it finishes sending the request.
// Observe the writable side at dispatch so even a failure before the response
// consumer starts waiting is retained. Resolve (rather than reject) until awaited.
const outgoingRequests = new WeakMap<ClientRequest, Promise<Error | undefined>>();

export const observeOutgoingRequest = (request: ClientRequest): Promise<Error | undefined> => {
  const existing = outgoingRequests.get(request);
  if (existing) {
    return existing;
  }
  const completion = new Promise<Error | undefined>((resolve) => {
    const settle = (error?: Error) => {
      request.off('finish', onFinish);
      request.off('error', onError);
      request.off('close', onClose);
      resolve(error);
    };
    const onFinish = () => settle();
    const onError = (error: Error) => settle(error);
    // If close wins before the observed finish event, buffered bytes may
    // have been discarded even if writableFinished later reads as true.
    const onClose = () => settle(new AxiosError('Request upload ended before completion', AxiosError.ERR_NETWORK));
    if (request.writableFinished) {
      onFinish();
    } else if (request.destroyed || request.closed) {
      onClose();
    } else {
      request.once('finish', onFinish);
      request.once('error', onError);
      request.once('close', onClose);
    }
  });
  outgoingRequests.set(request, completion);

  return completion;
};

/** Wait only after consuming the response, so a full-duplex exchange cannot deadlock. */
export const waitForOutgoingRequest = async (
  request: unknown, signal?: RequestSignal, deadline?: RequestDeadline
): Promise<void> => {
  // Custom adapters need not expose a Node request.
  if (!(request instanceof ClientRequest)) {
    return;
  }
  const completion = observeOutgoingRequest(request);
  try {
    // Axios may detach its cancellation listener at response end.
    const error = request.writableFinished ? await completion :
      await waitForProxyResolution(() => completion, signal, deadline);
    if (error) {
      throw error;
    }
  } catch (error) {
    if (!request.writableFinished && !request.destroyed) {
      request.destroy();
    }
    throw error;
  }
};

/**
 * A fully received HTTP response is still useful even if sending subsequently
 * fails. Report that failure without replacing the status or body. OAuth2
 * callers must instead use waitForOutgoingRequest: a token must not be
 * persisted when its request upload failed.
 */
export const waitForResponseUpload = async (request: unknown, signal: RequestSignal, timeline?: NetworkLogEntry[]): Promise<void> => {
  try {
    await waitForOutgoingRequest(request, signal);
  } catch (error) {
    const failure = error as AxiosError;
    const cancelled = failure?.name === 'AbortError' || failure?.name === 'CanceledError' || failure?.code === AxiosError.ERR_CANCELED;
    timeline?.push({
      timestamp: new Date(),
      type: cancelled ? 'info' : 'error',
      message: cancelled ? 'Request upload: Request cancelled' : `Request upload: ${failure?.message || 'Failed before completion'}`
    });
  }
};

/**
 * Node removes its socket-to-request drain listener when the final response
 * parser completes, even if the request is still uploading. Preserve public
 * stream backpressure for that remaining writable lifetime only. The native
 * listener runs first on versions that retain it; writableNeedDrain then
 * prevents a duplicate notification.
 */
export const preserveOutgoingBackpressure = (request: ClientRequest, response: IncomingMessage): void => {
  const socket = request.socket;
  if (!socket || request.writableFinished || request.destroyed) {
    return;
  }
  const forwardDrain = () => {
    if (response.complete && request.socket === socket && !request.destroyed &&
        !request.writableFinished && request.writableNeedDrain && !socket.writableNeedDrain) {
      request.emit('drain');
    }
  };
  const cleanup = () => {
    socket.off('drain', forwardDrain);
    response.off('end', forwardDrain);
    request.off('finish', cleanup);
    request.off('close', cleanup);
    request.off('error', cleanup);
  };
  socket.on('drain', forwardDrain);
  // Also handle a drained socket when the response parser finishes before
  // the consumer starts reading; neither event should resume a blocked socket.
  response.once('end', forwardDrain);
  request.once('finish', cleanup);
  request.once('close', cleanup);
  request.once('error', cleanup);
};
