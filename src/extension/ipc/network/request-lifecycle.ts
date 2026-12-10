import { AxiosError, CanceledError, type AxiosRequestConfig } from 'axios';
import { ClientRequest, type IncomingMessage } from 'http';
import type { Readable } from 'stream';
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

// Node coerces delays above the signed 32-bit maximum to 1ms.
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Schedule against a monotonic deadline, including budgets longer than one Node timer. */
export const scheduleRequestDeadline = (deadline: RequestDeadline, expire: () => void): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const remaining = requestTimeLeft(deadline);
    if (remaining <= 0) {
      expire();

      return;
    }
    timer = setTimeout(schedule, Math.min(MAX_TIMER_DELAY_MS, Math.ceil(remaining)));
  };
  schedule();

  return () => clearTimeout(timer);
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
    let clearDeadline: (() => void) | undefined;
    const cleanup = () => {
      settled = true;
      clearDeadline?.();
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new CanceledError());
    };
    if (deadline) {
      remainingRequestTime(deadline);
      clearDeadline = scheduleRequestDeadline(deadline, () => {
        cleanup();
        reject(requestTimeoutError(deadline.timeout, deadline.policy));
      });
      if (settled) {
        return;
      }
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();

      return;
    }
    // Always observe the work's settlement, including a late rejection after cancellation.
    Promise.resolve().then(() => {
      if (!settled) {
        if (deadline) {
          remainingRequestTime(deadline);
        }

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
      if (signal?.aborted) {
        reject(new CanceledError());
      } else if (deadline && requestTimeLeft(deadline) <= 0) {
        reject(requestTimeoutError(deadline.timeout, deadline.policy));
      } else {
        reject(error);
      }
    });
  });
};

// HTTP can finish receiving the response before it finishes sending the request.
// Observe the writable side at dispatch so even a failure before the response
// consumer starts waiting is retained. Resolve (rather than reject) until awaited.
const outgoingRequests = new WeakMap<ClientRequest, Promise<Error | undefined>>();
const settledUploads = new WeakMap<ClientRequest, number>();
const outgoingDeadlines = new WeakMap<ClientRequest, RequestDeadline>();
const responseTeardownTimeouts = new WeakMap<ClientRequest, AxiosError>();
const responseCompletionTimeouts = new WeakMap<ClientRequest, AxiosError>();

/** Record the deadline at the response end event, not the consumer continuation. */
export const recordResponseCompletion = (request: ClientRequest, deadline?: RequestDeadline): void => {
  if (deadline && requestTimeLeft(deadline) <= 0) {
    responseCompletionTimeouts.set(request, requestTimeoutError(deadline.timeout, deadline.policy));
  }
};

/** Retain the timeout that caused the transport to destroy an incomplete response. */
export const recordResponseTeardownTimeout = (request: ClientRequest, error: AxiosError): void => {
  responseTeardownTimeouts.set(request, error);
};

export const normalizeResponseBodyError = (request: unknown, error: unknown): unknown => {
  if (request instanceof ClientRequest) {
    const timeout = responseTeardownTimeouts.get(request);
    const failure = error as { code?: string; cause?: unknown } | undefined;
    if (timeout && (failure?.cause === timeout || (request.destroyed &&
      (failure?.code === 'ECONNRESET' || failure?.code === 'ERR_STREAM_PREMATURE_CLOSE')))) {
      return timeout;
    }
  }

  return error;
};
/** Consume a complete body, retaining the actual timeout on transport teardown. */
export const readResponseBody = async (stream: Readable, request: unknown, signal?: RequestSignal): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  const cancellation = new CanceledError();
  let canceled = false;
  const abort = () => {
    if (stream.readableEnded) {
      return;
    }
    canceled = true;
    stream.destroy(cancellation);
    if (request instanceof ClientRequest && !request.destroyed) {
      request.destroy(cancellation);
    }
  };
  // Attach the iterator before destruction so its error handler owns abort.
  const reading = (async () => {
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
  })();
  signal?.addEventListener?.('abort', abort, { once: true });
  try {
    if (signal?.aborted) {
      abort();
    }
    await reading;
    if (canceled) {
      throw cancellation;
    }
  } catch (error) {
    throw canceled ? cancellation : normalizeResponseBodyError(request, error);
  } finally {
    signal?.removeEventListener?.('abort', abort);
  }

  const lateResponse = request instanceof ClientRequest ? responseCompletionTimeouts.get(request) : undefined;
  if (lateResponse) {
    throw lateResponse;
  }

  return Buffer.concat(chunks);
};

export const observeOutgoingRequest = (request: ClientRequest, deadline?: RequestDeadline): Promise<Error | undefined> => {
  if (deadline) {
    outgoingDeadlines.set(request, deadline);
  }
  const existing = outgoingRequests.get(request);
  if (existing) {
    return existing;
  }
  const completion = new Promise<Error | undefined>((resolve) => {
    const settle = (error?: Error) => {
      request.off('finish', onFinish);
      request.off('error', onError);
      request.off('close', onClose);
      settledUploads.set(request, monotonicNow());
      resolve(error);
    };
    const onFinish = () => {
      const budget = outgoingDeadlines.get(request);
      settle(budget && requestTimeLeft(budget) <= 0 ? requestTimeoutError(budget.timeout, budget.policy) : undefined);
    };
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
  const transportDeadline = outgoingDeadlines.get(request);
  const budget = !deadline || (transportDeadline && transportDeadline.expiresAt < deadline.expiresAt) ? transportDeadline : deadline;
  try {
    // Axios may detach its cancellation listener at response end.
    let error: Error | undefined;
    if (settledUploads.has(request)) {
      error = await completion;
    } else {
      // Capture cancellation at the event itself rather than after promise
      // continuation. A finish/error recorded first must retain its outcome.
      let canceledWhilePending = false;
      const markCancellation = () => {
        canceledWhilePending = !settledUploads.has(request);
      };
      signal?.addEventListener?.('abort', markCancellation, { once: true });
      try {
        if (signal?.aborted) {
          markCancellation();
        }
        error = await waitForProxyResolution(() => completion, signal, budget);
      } catch (failure) {
        if (!canceledWhilePending && settledUploads.has(request)) {
          error = await completion;
        } else {
          throw failure;
        }
      } finally {
        signal?.removeEventListener?.('abort', markCancellation);
      }
    }
    // Compare terminal event time before reporting either success or failure.
    // A caller (notably OAuth2) may have a stricter deadline than the transport.
    const completedAt = settledUploads.get(request);
    if (budget && completedAt !== undefined && completedAt >= budget.expiresAt) {
      throw requestTimeoutError(budget.timeout, budget.policy);
    }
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
export const ERROR_RESPONSE_UPLOAD_GRACE_MS = 5000;

export const waitForResponseUpload = async (request: unknown, signal: RequestSignal, timeline?: NetworkLogEntry[], errorResponse = false): Promise<void> => {
  try {
    // Successful untimed uploads retain their unlimited budget. A complete
    // HTTP rejection must not be withheld indefinitely by a rejected upload.
    const grace = errorResponse && request instanceof ClientRequest && !outgoingDeadlines.has(request)
      ? createRequestDeadline(ERROR_RESPONSE_UPLOAD_GRACE_MS) : undefined;
    await waitForOutgoingRequest(request, signal, grace);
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
