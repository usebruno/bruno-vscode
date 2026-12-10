import { describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';
import { PassThrough } from 'stream';
import { ClientRequest } from 'http';
import { EventEmitter } from 'events';
import { createRequestDeadline, MAX_TIMER_DELAY_MS, ERROR_RESPONSE_UPLOAD_GRACE_MS, readResponseBody, observeOutgoingRequest, normalizeResponseBodyError, recordResponseCompletion, recordResponseTeardownTimeout, waitForOutgoingRequest, waitForProxyResolution, waitForResponseUpload } from './request-lifecycle';
import type { NetworkLogEntry } from '@bruno-types';

describe('waitForProxyResolution', () => {
  it('does not start work for an already-canceled request', async () => {
    const controller = new AbortController();
    controller.abort();
    const work = vi.fn(async () => 1);
    await expect(waitForProxyResolution(work, controller.signal)).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
    expect(work).not.toHaveBeenCalled();
  });

  it('does not dispatch deferred work after the deadline', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const work = vi.fn(async () => 1);
    try {
      const pending = waitForProxyResolution(work, undefined, createRequestDeadline(100));
      clock.mockReturnValue(101);
      await expect(pending).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(work).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('removes listeners after success and rejection', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await expect(waitForProxyResolution(async () => 1, controller.signal)).resolves.toBe(1);
    await expect(waitForProxyResolution(async () => { throw new Error('discovery failed'); }, controller.signal)).rejects.toThrow('discovery failed');
    expect(add).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[1][1]);
  });

  it('bounds a shared wait without canceling the underlying promise', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      let finish!: (value: number) => void;
      const work = new Promise<number>((resolve) => { finish = resolve; });
      const short = waitForProxyResolution(() => work, undefined, createRequestDeadline(100));
      const long = waitForProxyResolution(() => work, undefined, createRequestDeadline(500));
      const failure = expect(short).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await Promise.all([failure, vi.advanceTimersByTimeAsync(100)]);
      finish(42);
      await expect(long).resolves.toBe(42);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([-60_000, 60_000])('does not expire discovery when the wall clock jumps by %dms', async (jump) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const deadline = createRequestDeadline(100);
      let finish!: (value: number) => void;
      const work = new Promise<number>((resolve) => { finish = resolve; });
      const waiting = waitForProxyResolution(() => work, undefined, deadline);
      const result = expect(waiting).resolves.toBe(42);
      vi.setSystemTime(Date.now() + jump);
      await vi.advanceTimersByTimeAsync(50);
      finish(42);
      await result;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the Axios timeout error policy when proxy resolution expires', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    try {
      const deadline = createRequestDeadline(50, {
        timeoutErrorMessage: 'custom timeout', transitional: { clarifyTimeoutError: true }
      });
      const waiting = waitForProxyResolution(() => new Promise<never>(() => undefined), undefined, deadline);
      const failure = expect(waiting).rejects.toMatchObject({ code: AxiosError.ETIMEDOUT, message: 'custom timeout' });
      await Promise.all([failure, vi.advanceTimersByTimeAsync(50)]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('schedules large discovery deadlines in Node-safe intervals', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const deadline = createRequestDeadline(MAX_TIMER_DELAY_MS + 100);
      const waiting = waitForProxyResolution(() => new Promise<never>(() => undefined), undefined, deadline);
      const failure = expect(waiting).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
      expect(vi.getTimerCount()).toBe(1);
      await Promise.all([failure, vi.advanceTimersByTimeAsync(100)]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([50, 101])('uses the monotonic deadline when discovery rejects at %dms before the timer runs', async (elapsed) => {
    // Freeze the timer queue but advance the monotonic clock independently.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const error = new Error('lookup failed');
      const deadline = createRequestDeadline(100);
      const waiting = waitForProxyResolution(async () => {
        clock.mockReturnValue(elapsed);
        throw error;
      }, undefined, deadline);
      if (elapsed > 100) {
        await expect(waiting).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      } else {
        await expect(waiting).rejects.toBe(error);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it('handles a late rejection after cancellation without an unhandled rejection', async () => {
    const controller = new AbortController();
    let rejectWork!: (error: Error) => void;
    const work = new Promise<never>((_, reject) => { rejectWork = reject; });
    const waiting = waitForProxyResolution(() => work, controller.signal);
    const result = expect(waiting).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
    await Promise.all([result, Promise.resolve().then(() => controller.abort())]);
    rejectWork(new Error('late failure'));
    await new Promise((resolve) => setImmediate(resolve));
  });
});

describe('waitForOutgoingRequest', () => {
  // Model only the public writable lifecycle of a Node ClientRequest. The
  // integration tests exercise real sockets, while these cover timer races.
  const pendingRequest = () => {
    const request = Object.setPrototypeOf(new EventEmitter(), ClientRequest.prototype) as ClientRequest;
    Object.defineProperties(request, {
      writableFinished: { value: false, writable: true },
      destroyed: { value: false, writable: true },
      closed: { value: false, writable: true }
    });
    const destroy = vi.fn(() => {
      Object.defineProperty(request, 'destroyed', { value: true });
      request.emit('close');

      return request;
    });
    Object.defineProperty(request, 'destroy', { value: destroy });

    return { request, destroy };
  };

  it('bounds an outstanding upload independently of the transport timer', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request, destroy } = pendingRequest();
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request);
      await vi.advanceTimersByTimeAsync(40);
      const pending = waitForOutgoingRequest(request, undefined, deadline);
      const failure = expect(pending).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await Promise.all([failure, vi.advanceTimersByTimeAsync(60)]);
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(request.listenerCount('finish')).toBe(0);
      expect(request.listenerCount('error')).toBe(0);
      expect(request.listenerCount('close')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves an upload failure recorded before the deadline', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request } = pendingRequest();
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request);
      await vi.advanceTimersByTimeAsync(50);
      const failure = new AxiosError('upload connection lost', AxiosError.ERR_NETWORK);
      request.emit('error', failure);
      await vi.advanceTimersByTimeAsync(51);
      await expect(waitForOutgoingRequest(request, undefined, deadline)).rejects.toBe(failure);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['error', 'close'] as const)('classifies a late upload %s as a timeout', async (event) => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request } = pendingRequest();
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request, deadline);
      await vi.advanceTimersByTimeAsync(101);
      if (event === 'error') {
        request.emit('error', new AxiosError('upload failed', AxiosError.ERR_NETWORK));
      } else {
        request.emit('close');
      }
      await expect(waitForOutgoingRequest(request)).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves only a recorded transport timeout on incomplete response teardown', () => {
    const { request } = pendingRequest();
    const reset = Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
    expect(normalizeResponseBodyError(request, reset)).toBe(reset);
    const timeout = new AxiosError('upload timed out', AxiosError.ECONNABORTED);
    recordResponseTeardownTimeout(request, timeout);
    const aborted = Object.assign(new Error('aborted'), { code: 'ECONNRESET', cause: timeout });
    expect(normalizeResponseBodyError(request, aborted)).toBe(timeout);
    const unrelated = new Error('invalid response encoding');
    expect(normalizeResponseBodyError(request, unrelated)).toBe(unrelated);
  });

  it.each([99, 101])('records the upload finish outcome at %dms even when consumed later', async (elapsed) => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request } = pendingRequest();
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request, deadline);
      await vi.advanceTimersByTimeAsync(elapsed);
      Object.defineProperty(request, 'writableFinished', { value: true });
      request.emit('finish');
      await vi.advanceTimersByTimeAsync(200);
      const timeline: NetworkLogEntry[] = [];
      await waitForResponseUpload(request, undefined, timeline);
      if (elapsed > 100) {
        expect(timeline).toContainEqual(expect.objectContaining({
          type: 'error', message: 'Request upload: timeout of 100ms exceeded'
        }));
      } else {
        expect(timeline).toEqual([]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts an in-budget finish even when the waiting continuation runs late', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const { request, destroy } = pendingRequest();
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request, deadline);
      const waiting = waitForOutgoingRequest(request, undefined, deadline);
      await Promise.resolve();
      clock.mockReturnValue(99);
      Object.defineProperty(request, 'writableFinished', { value: true });
      request.emit('finish');
      clock.mockReturnValue(101);
      await expect(waiting).resolves.toBeUndefined();
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('does not reject an already completed upload after the deadline', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request, destroy } = pendingRequest();
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request);
      Object.defineProperty(request, 'writableFinished', { value: true });
      request.emit('finish');
      await vi.advanceTimersByTimeAsync(101);
      await expect(waitForOutgoingRequest(request, undefined, deadline)).resolves.toBeUndefined();
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it('records a cancelled upload without rejecting a fully received response', async () => {
    const { request, destroy } = pendingRequest();
    const controller = new AbortController();
    const timeline: NetworkLogEntry[] = [];
    observeOutgoingRequest(request);
    const waiting = waitForResponseUpload(request, controller.signal, timeline);
    controller.abort();
    await expect(waiting).resolves.toBeUndefined();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'info', message: 'Request upload: Request cancelled'
    }));
  });

  it.each(['finish-first', 'abort-first'] as const)('preserves upload event order (%s)', async (order) => {
    const { request, destroy } = pendingRequest();
    const controller = new AbortController();
    observeOutgoingRequest(request);
    const waiting = waitForOutgoingRequest(request, controller.signal);
    const assertion = order === 'finish-first'
      ? expect(waiting).resolves.toBeUndefined()
      : expect(waiting).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
    const finish = () => {
      Object.defineProperty(request, 'writableFinished', { value: true });
      request.emit('finish');
    };
    if (order === 'finish-first') {
      finish();
      controller.abort();
    } else {
      controller.abort();
      finish();
    }
    await assertion;
    expect(destroy).not.toHaveBeenCalled();
  });

  it('cancels an incomplete response body and its upload', async () => {
    const { request, destroy } = pendingRequest();
    const stream = new PassThrough();
    const controller = new AbortController();
    stream.write('partial');
    const reading = readResponseBody(stream, request, controller.signal);
    const assertion = expect(reading).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
    controller.abort();
    await assertion;
    expect(stream.destroyed).toBe(true);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('bounds only an untimed rejected upload after a complete error response', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request, destroy } = pendingRequest();
      const timeline: NetworkLogEntry[] = [];
      const waiting = waitForResponseUpload(request, undefined, timeline, true);
      await vi.advanceTimersByTimeAsync(ERROR_RESPONSE_UPLOAD_GRACE_MS);
      await waiting;
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(timeline).toContainEqual(expect.objectContaining({ type: 'error', message: expect.stringContaining('timeout') }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an untimed upload active after an early response until it finishes', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request, destroy } = pendingRequest();
      const timeline: NetworkLogEntry[] = [];
      observeOutgoingRequest(request);
      const waiting = waitForResponseUpload(request, undefined, timeline);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(destroy).not.toHaveBeenCalled();
      Object.defineProperty(request, 'writableFinished', { value: true });
      request.emit('finish');
      await expect(waiting).resolves.toBeUndefined();
      expect(destroy).not.toHaveBeenCalled();
      expect(timeline).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

});


describe('response completion deadline', () => {
  it.each([99, 101])('uses response end time %d even if consumption resumes later', async (elapsed) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const request = Object.create(ClientRequest.prototype) as ClientRequest;
    const stream = new PassThrough();
    try {
      const deadline = createRequestDeadline(100);
      clock.mockReturnValue(elapsed);
      recordResponseCompletion(request, deadline);
      stream.end('body');
      clock.mockReturnValue(200);
      const result = readResponseBody(stream, request);
      if (elapsed < 100) {
        await expect(result).resolves.toEqual(Buffer.from('body'));
      } else {
        await expect(result).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      }
    } finally {
      stream.destroy();
      clock.mockRestore();
    }
  });
});
