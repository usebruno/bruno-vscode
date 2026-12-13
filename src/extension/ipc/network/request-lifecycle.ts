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
export const pendingProxyConnections = new WeakMap<ClientRequest, { signal: AbortSignal; deadline?: RequestDeadline; onStart: () => void }>();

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

// Limit PAC, certificate and file-body reads to half the default four libuv
// workers. Even a cancelled read still owns its slot until native
// I/O settles. Do not queue more work behind a stalled filesystem.
const MAX_PENDING_LOCAL_READS = 2;
let pendingLocalReads = 0;
// Only admitted streaming parts may wait for capacity; preparation remains
// fail-fast. Bound the queue independently of the libuv reservation count.
const MAX_WAITING_STREAM_READS = 64;
const waitingStreamReads = new Set<() => void>();
export const reserveLocalReadSlot = (): (() => void) => {
  if (pendingLocalReads >= MAX_PENDING_LOCAL_READS) {
    throw Object.assign(new Error('Local file reads are busy, retry the request'), { code: 'EBUSY' });
  }
  pendingLocalReads++;
  let released = false;

  return () => {
    if (!released) {
      released = true;
      pendingLocalReads--;
      waitingStreamReads.values().next().value?.();
    }
  };
};

export const withLocalReadSlot = async <T>(read: () => Promise<T>): Promise<T> => {
  const release = reserveLocalReadSlot();
  try {
    return await read();
  } finally {
    release();
  }
};

/** Wait only for an admitted stream's next native read, never for network I/O. */
export const withStreamingReadSlot = async <T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> => {
  signal.throwIfAborted();
  const release = pendingLocalReads < MAX_PENDING_LOCAL_READS
    ? reserveLocalReadSlot()
    : await new Promise<() => void>((resolve, reject) => {
        if (waitingStreamReads.size >= MAX_WAITING_STREAM_READS) {
          reject(Object.assign(new Error('Streaming file reads are busy, retry the request'), { code: 'EBUSY' }));

          return;
        }
        const cleanup = () => {
          waitingStreamReads.delete(admit);
          signal.removeEventListener('abort', abort);
        };
        const abort = () => {
          cleanup();
          reject(signal.reason);
        };
        const admit = () => {
          cleanup();
          resolve(reserveLocalReadSlot());
        };
        waitingStreamReads.add(admit);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) {
          abort();
        }
      });
  try {
    signal.throwIfAborted();

    return await read();
  } finally {
    release();
  }
};

// File and certificate reads belong to a single preparation step. Stop
// their I/O when the caller's deadline or cancellation ends the wait.
export const waitForRequestRead = async <T>(
  read: (signal: AbortSignal) => Promise<T>, signal: RequestSignal, deadline?: RequestDeadline
): Promise<T> => {
  const controller = new AbortController();
  try {
    return await waitForProxyResolution(() => read(controller.signal), signal, deadline);
  } finally {
    controller.abort();
  }
};

// HTTP can finish receiving the response before it finishes sending the request.
// Observe the writable side at dispatch so even a failure before the response
// consumer starts waiting is retained. Resolve (rather than reject) until awaited.
const outgoingRequests = new WeakMap<ClientRequest, Promise<Error | undefined>>();
const settledUploads = new WeakMap<ClientRequest, number>();
// null records an explicitly unlimited transport timeout.
const outgoingDeadlines = new WeakMap<ClientRequest, RequestDeadline | null>();
const responseTeardownTimeouts = new WeakMap<ClientRequest, AxiosError>();
const responseCompletionTimeouts = new WeakMap<ClientRequest, AxiosError>();
const responseEndTimes = new WeakMap<Readable, number>();
const observeResponseEnd = (stream: Readable): number => {
  const recorded = responseEndTimes.get(stream);
  if (recorded !== undefined) return recorded;
  const now = monotonicNow();
  responseEndTimes.set(stream, now);
  return now;
};

/** Record the deadline at the response end event, not the consumer continuation. */
export const recordResponseCompletion = (request: ClientRequest, deadline?: RequestDeadline, stream?: Readable): void => {
  // An unlimited exchange stays unlimited until the peer finishes its
  // response. Only cleanup of a remaining upload uses the fallback grace.
  if (outgoingDeadlines.get(request) === null) {
    outgoingDeadlines.delete(request);
  }
  const observedAt = stream ? observeResponseEnd(stream) : monotonicNow();
  if (deadline && observedAt >= deadline.expiresAt) {
    responseCompletionTimeouts.set(request, requestTimeoutError(deadline.timeout, deadline.policy));
  }
};

/** Buffered native adapters consume the response before returning it. */
export const getResponseCompletionFailure = (request: unknown): AxiosError | undefined =>
  request instanceof ClientRequest ? responseCompletionTimeouts.get(request) : undefined;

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
/** An authentication retry must not replace the failure of its preceding challenge. */
export const getRequestDeadlineFailure = (request: ClientRequest, observedAt?: number): AxiosError | undefined => {
  const recorded = responseTeardownTimeouts.get(request) ?? responseCompletionTimeouts.get(request);
  if (recorded) {
    return recorded;
  }
  const deadline = outgoingDeadlines.get(request);
  if (deadline) {
    if (observedAt !== undefined) {
      return observedAt >= deadline.expiresAt ? requestTimeoutError(deadline.timeout, deadline.policy) : undefined;
    }
    const uploadAt = settledUploads.get(request);
    const response = (request as ClientRequest & { res?: IncomingMessage }).res;
    if ((uploadAt !== undefined && uploadAt >= deadline.expiresAt) ||
        (requestTimeLeft(deadline) <= 0 && (uploadAt === undefined || !response?.readableEnded))) {
      return requestTimeoutError(deadline.timeout, deadline.policy);
    }
  }

  return undefined;
};

// Adapters that bypass the managed transport can still return streaming
// responses. Keep their original budget even between headers and consumption.
type AdapterBodyState = {
  deadline: RequestDeadline;
  settledAt?: number;
  timeout?: AxiosError;
  silentClose?: boolean;
  settle: () => void;
};
const adapterBodies = new WeakMap<Readable, AdapterBodyState>();
export const trackAdapterResponseBody = (
  stream: Readable, request: unknown, deadline: RequestDeadline, onTimeout?: (error: AxiosError) => void,
  onSettled?: () => void
): void => {
  // A custom adapter may return its own stream after the raw HTTP body ended.
  if (adapterBodies.has(stream)) {
    return;
  }
  let cancel: (() => void) | undefined;
  const settle = () => {
    if (state.settledAt !== undefined) return;
    state.settledAt = monotonicNow();
    cancel?.();
    stream.off('end', settle);
    stream.off('error', settle);
    stream.off('close', settle);
    onSettled?.();
  };
  const state: AdapterBodyState = { deadline, settle };
  adapterBodies.set(stream, state);
  if (stream.readableEnded || stream.closed) {
    settle();
    return;
  }
  // Observe an error even if the caller has not started consuming the body.
  stream.prependOnceListener('end', settle);
  stream.prependOnceListener('error', settle);
  stream.prependOnceListener('close', settle);
  cancel = scheduleRequestDeadline(deadline, () => {
    if (state.settledAt === undefined) {
      // A stream that silently closed before this callback no longer owns
      // a pending body. Prefer its known failure to a synthetic timeout.
      if (stream.closed && !stream.readableEnded) {
        state.silentClose = true;
        settle();
        return;
      }
      state.timeout = requestTimeoutError(deadline.timeout, deadline.policy);
      stream.destroy(state.timeout);
      onTimeout?.(state.timeout);
      if (request instanceof ClientRequest && !request.destroyed && !request.writableFinished) {
        request.destroy(state.timeout);
      }
    }
  });
};

/** Consume a complete body, retaining the actual timeout on transport teardown. */
export const readResponseBody = async (stream: Readable, request: unknown, signal?: RequestSignal, retainBody = true): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  const cancellation = new CanceledError();
  const adapterBody = adapterBodies.get(stream);
  if (adapterBody?.timeout) {
    throw adapterBody.timeout;
  }
  const deadline = adapterBody?.deadline ?? (request instanceof ClientRequest ? outgoingDeadlines.get(request) : undefined);
  let timeout: AxiosError | undefined;
  let clearDecodedDeadline: (() => void) | undefined;
  let canceled = false;
  let rejectRead!: (error: Error) => void;
  const interrupted = new Promise<never>((_, reject) => { rejectRead = reject; });
  let decodedAt: number | undefined = adapterBody?.settledAt ?? (stream.readableEnded ? observeResponseEnd(stream) : undefined);
  const abort = () => {
    if (decodedAt !== undefined || stream.readableEnded) {
      return;
    }
    canceled = true;
    chunks.length = 0;
    rejectRead(cancellation);
    stream.destroy(cancellation);
    if (request instanceof ClientRequest && !request.destroyed) {
      request.destroy(cancellation);
    }
  };
  // Sample the first terminal event before later listeners or promise continuations.
  const onDecodedSettlement = () => {
    decodedAt ??= monotonicNow();
    clearDecodedDeadline?.();
  };
  const onDecodedEnd = () => {
    decodedAt ??= observeResponseEnd(stream);
    onDecodedSettlement();
  };
  stream.prependOnceListener('end', onDecodedEnd);
  stream.prependOnceListener('error', onDecodedSettlement);
  stream.prependOnceListener('close', onDecodedSettlement);
  // Node's async iterator can report an empty successful result if destroy()
  // was called before iteration, even while the asynchronous _destroy is pending.
  // Observe actual termination in that case, not the iterator's early return.
  const prematureClose = () => Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  // emitClose:false suppresses the only notification for a silent destroy.
  // Watch only streams that opt out of close, including bounded reads.
  // Preserve the deadline while asynchronous destruction is still pending.
  let checkClosed: ReturnType<typeof setInterval> | undefined;
  const state = (stream as Readable & { _readableState?: { emitClose?: boolean } })._readableState;
  let silentClose = adapterBody?.silentClose ?? false;
  let cleanupDestroyedRead: (() => void) | undefined;
  const checkSilentClose = (): boolean => {
    if (!stream.closed || stream.readableEnded || timeout || adapterBody?.timeout) {
      return false;
    }
    // A suppressed close has no observable event timestamp. If it is
    // already closed when the watchdog runs, report the known failure.
    if (decodedAt === undefined || adapterBody?.silentClose) {
      silentClose = true;
    }
    onDecodedSettlement();
    if (adapterBody && adapterBody.settledAt === undefined) {
      adapterBody.silentClose = silentClose;
      adapterBody.settle();
    }
    cleanupDestroyedRead?.();
    rejectRead(stream.errored ?? prematureClose());
    return true;
  };
  if (state?.emitClose === false && (!stream.destroyed || deadline) && !stream.closed) {
    checkClosed = setInterval(checkSilentClose, 50);
    checkClosed.unref();
  }
  const reading = stream.destroyed && !stream.readableEnded ? new Promise<void>((_resolve, reject) => {
    const cleanup = () => {
      stream.off('error', failed);
      stream.off('close', closed);
    };
    cleanupDestroyedRead = cleanup;
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    const closed = () => failed(stream.errored ?? prematureClose());
    if (stream.closed) {
      closed();
    } else {
      // Keep observing late errors even if the caller times out first.
      stream.once('error', failed);
      stream.once('close', closed);
      // A destroyed stream cannot supply more data, and emitClose:false
      // can suppress the only success-free terminal event. With no budget
      // there is no bound on this wait. Fail now, keeping the late error
      // observer installed until a terminal event (or stream collection).
      if (!deadline) {
        reject(stream.errored ?? prematureClose());
      }
    }
  }) : (async () => {
    for await (const chunk of stream) {
      if (retainBody && !timeout && !canceled) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    }
  })();
  signal?.addEventListener?.('abort', abort, { once: true });
  try {
    if (signal?.aborted) {
      abort();
    }
    if (deadline && decodedAt === undefined && !canceled) {
      clearDecodedDeadline = scheduleRequestDeadline(deadline, () => {
        if (decodedAt !== undefined || canceled || (state?.emitClose === false && checkSilentClose())) {
          return;
        }
        timeout = requestTimeoutError(deadline.timeout, deadline.policy);
        chunks.length = 0;
        rejectRead(timeout);
        stream.destroy(timeout);
        if (request instanceof ClientRequest && !request.destroyed && !request.writableFinished) {
          request.destroy(timeout);
        }
      });
    }
    // The iterator still owns stream errors during asynchronous destruction,
    // but slow decoder cleanup must not extend the caller's deadline.
    await Promise.race([reading, interrupted]);
    if (timeout) {
      throw timeout;
    }
    if (canceled) {
      throw cancellation;
    }
  } catch (error) {
    if (timeout || canceled) {
      throw timeout ?? cancellation;
    }
    if (!silentClose && deadline && (decodedAt ?? monotonicNow()) >= deadline.expiresAt) {
      throw requestTimeoutError(deadline.timeout, deadline.policy);
    }
    throw normalizeResponseBodyError(request, error);
  } finally {
    clearInterval(checkClosed);
    clearDecodedDeadline?.();
    signal?.removeEventListener?.('abort', abort);
    stream.off('end', onDecodedEnd);
    stream.off('error', onDecodedSettlement);
    stream.off('close', onDecodedSettlement);
  }

  const lateResponse = request instanceof ClientRequest ? responseCompletionTimeouts.get(request) : undefined;
  if (lateResponse) {
    throw lateResponse;
  }

  if (deadline && (decodedAt ?? monotonicNow()) >= deadline.expiresAt) {
    throw requestTimeoutError(deadline.timeout, deadline.policy);
  }

  return Buffer.concat(chunks);
};

export const observeOutgoingRequest = (request: ClientRequest, deadline?: RequestDeadline | null): Promise<Error | undefined> => {
  if (deadline !== undefined) {
    outgoingDeadlines.set(request, deadline);
  }
  const existing = outgoingRequests.get(request);
  if (existing) {
    return existing;
  }
  const completion = new Promise<Error | undefined>((resolve) => {
    const settle = (error?: Error, completedAt = monotonicNow()) => {
      request.off('finish', onFinish);
      request.off('error', onError);
      request.off('close', onClose);
      settledUploads.set(request, completedAt);
      resolve(error);
    };
    const onFinish = () => {
      const completedAt = monotonicNow();
      const budget = outgoingDeadlines.get(request);
      settle(budget && completedAt >= budget.expiresAt ? requestTimeoutError(budget.timeout, budget.policy) : undefined, completedAt);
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
export const RESPONSE_UPLOAD_GRACE_MS = 5000;

// An authentication retry requires a successful upload. Ordinary responses
// retain their status and body and record any upload failure in the timeline.
export const finishResponseUpload = (request: unknown, signal: RequestSignal): Promise<void> => {
  const grace = request instanceof ClientRequest && !outgoingDeadlines.has(request)
    ? createRequestDeadline(RESPONSE_UPLOAD_GRACE_MS) : undefined;

  return waitForOutgoingRequest(request, signal, grace);
};

export const waitForResponseUpload = async (request: unknown, signal: RequestSignal, timeline?: NetworkLogEntry[]): Promise<void> => {
  try {
    await finishResponseUpload(request, signal);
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
  // A synthetic drain cannot reset Node's private needDrain flag. Track
  // actual public write() results instead of treating that stale flag as
  // proof of a new blocked write. Native drains clear the same state.
  let pendingDrain = request.writableNeedDrain;
  const originalWrite = request.write;
  const write = function (this: ClientRequest, ...args: any[]): boolean {
    const accepted = Reflect.apply(originalWrite, this, args) as boolean;
    if (!accepted) {
      pendingDrain = true;
    }
    return accepted;
  } as typeof request.write;
  request.write = write;
  const onDrain = () => { pendingDrain = false; };
  request.prependListener('drain', onDrain);
  const forwardDrain = () => {
    if (response.complete && request.socket === socket && !request.destroyed &&
        !request.writableFinished && pendingDrain && !socket.writableNeedDrain) {
      pendingDrain = false;
      request.emit('drain');
    }
  };
  const cleanup = () => {
    request.off('drain', onDrain);
    if (request.write === write) {
      request.write = originalWrite;
    }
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
