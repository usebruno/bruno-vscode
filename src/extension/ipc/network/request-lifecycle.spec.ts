import { describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';
import { PassThrough } from 'stream';
import { ClientRequest, type IncomingMessage } from 'http';
import { EventEmitter } from 'events';
import { preserveOutgoingBackpressure, createRequestDeadline, getResponseCompletionFailure, getRequestDeadlineFailure, MAX_TIMER_DELAY_MS, RESPONSE_UPLOAD_GRACE_MS, readResponseBody, trackAdapterResponseBody, observeOutgoingRequest, normalizeResponseBodyError, recordResponseCompletion, recordResponseTeardownTimeout, waitForOutgoingRequest, waitForProxyResolution, waitForRequestRead, waitForResponseUpload } from './request-lifecycle';
import type { NetworkLogEntry } from '@bruno-types';
import { reserveLocalReadSlot, withStreamingReadSlot } from './request-lifecycle';

it('does not repeat a forwarded socket drain on response end while the request still reports backpressure', () => {
  const socket = Object.assign(new EventEmitter(), { writableNeedDrain: false });
  const originalWrite = vi.fn().mockReturnValue(false);
  const request = Object.assign(new EventEmitter(), { socket, writableNeedDrain: true, write: originalWrite });
  const response = Object.assign(new EventEmitter(), { complete: true });
  const drain = vi.fn();
  request.on('drain', drain);
  preserveOutgoingBackpressure(request as unknown as ClientRequest, response as unknown as IncomingMessage);
  socket.emit('drain');
  response.emit('end');
  expect(drain).toHaveBeenCalledOnce();
  socket.emit('drain');
  expect(drain).toHaveBeenCalledOnce();
  expect(request.write('more')).toBe(false);
  socket.emit('drain');
  expect(drain).toHaveBeenCalledTimes(2);
  expect(request.write('native')).toBe(false);
  request.emit('drain');
  socket.emit('drain');
  expect(drain).toHaveBeenCalledTimes(3);
  request.emit('finish');
  expect(request.write).toBe(originalWrite);
  expect(socket.listenerCount('drain')).toBe(0);
});

describe('admitted streaming reads', () => {
  it('waits for capacity and removes canceled waiters without releasing native reads early', async () => {
    const first = reserveLocalReadSlot();
    const second = reserveLocalReadSlot();
    const canceled = new AbortController();
    const read = vi.fn(async () => 42);
    const skipped = vi.fn(async () => 0);
    try {
      const pending = withStreamingReadSlot(read, new AbortController().signal);
      const aborted = expect(withStreamingReadSlot(skipped, canceled.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(read).not.toHaveBeenCalled();
      canceled.abort();
      await aborted;
      expect(skipped).not.toHaveBeenCalled();
      expect(() => reserveLocalReadSlot()).toThrow(/busy/);
      first();
      await expect(pending).resolves.toBe(42);
      expect(read).toHaveBeenCalledOnce();
      expect(skipped).not.toHaveBeenCalled();
    } finally {
      first();
      second();
      canceled.abort();
    }
  });
});

describe('waitForRequestRead', () => {
  it('interrupts a private read on caller cancellation without waiting for its I/O to settle', async () => {
    const controller = new AbortController();
    const stopped = vi.fn();
    const pending = waitForRequestRead((signal) => new Promise(() => {
      signal.addEventListener('abort', stopped, { once: true });
      controller.abort();
    }), controller.signal);
    await expect(pending).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
    expect(stopped).toHaveBeenCalledOnce();
  });
});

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

  it.each([false, true])('expires an unmanaged adapter body and preserves finished uploads (%s)', async (finished) => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const { request, destroy } = pendingRequest();
    const stream = new PassThrough();
    try {
      Object.defineProperty(request, 'writableFinished', { value: finished });
      trackAdapterResponseBody(stream, request, createRequestDeadline(100)!);
      await vi.advanceTimersByTimeAsync(99);
      expect(stream.destroyed).toBe(false);
      expect(destroy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(stream.destroyed).toBe(true);
      if (finished) {
        expect(destroy).not.toHaveBeenCalled();
      } else {
        expect(destroy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: AxiosError.ECONNABORTED }));
      }
      await expect(readResponseBody(stream, request)).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
    } finally {
      stream.destroy();
      vi.useRealTimers();
    }
  });

  it.each(['timeout', 'close', 'cancel'] as const)('bounds a custom adapter body whose destruction already started (%s)', async (mode) => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    let releaseDestroy: (() => void) | undefined;
    const stream = new PassThrough({ destroy(error, callback) {
      releaseDestroy = () => callback(error);
    } });
    try {
      stream.destroy();
      expect(stream.destroyed).toBe(true);
      expect(stream.closed).toBe(false);
      trackAdapterResponseBody(stream, undefined, createRequestDeadline(100)!);
      const controller = new AbortController();
      const result = readResponseBody(stream, undefined, controller.signal);
      const assertion = expect(result).rejects.toMatchObject({ code: mode === 'timeout' ? AxiosError.ECONNABORTED
        : mode === 'cancel' ? AxiosError.ERR_CANCELED : 'ERR_STREAM_PREMATURE_CLOSE' });
      if (mode === 'timeout') {
        await vi.advanceTimersByTimeAsync(100);
      } else if (mode === 'cancel') {
        controller.abort();
      } else {
        releaseDestroy?.();
        releaseDestroy = undefined;
      }
      await assertion;
    } finally {
      releaseDestroy?.();
      stream.destroy();
      vi.useRealTimers();
    }
  });

  it.each(['destroy', 'error', 'end'])('settles untimed reads after %s during iteration with emitClose disabled', async (mode) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const stream = new PassThrough({ emitClose: false });
    try {
      const result = readResponseBody(stream, undefined);
      stream.write('data');
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (mode === 'end') {
        stream.end();
        await expect(result).resolves.toEqual(Buffer.from('data'));
      } else {
        const expected = mode === 'error' ? { message: 'decode failed' } : { code: 'ERR_STREAM_PREMATURE_CLOSE' };
        const failure = expect(result).rejects.toMatchObject(expected);
        stream.destroy(mode === 'error' ? new Error('decode failed') : undefined);
        await vi.advanceTimersByTimeAsync(50);
        await failure;
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stream.destroy();
      vi.useRealTimers();
    }
  });

  it('aborts adapter work when its own stream outlives a managed request', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const { request, destroy } = pendingRequest();
    const stream = new PassThrough();
    const expire = vi.fn();
    try {
      const deadline = createRequestDeadline(100)!;
      observeOutgoingRequest(request, deadline);
      request.emit('finish');
      recordResponseCompletion(request, deadline);
      Object.defineProperty(request, 'writableFinished', { value: true });
      trackAdapterResponseBody(stream, request, deadline, expire);
      await vi.advanceTimersByTimeAsync(100);
      expect(expire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: AxiosError.ECONNABORTED }));
      expect(stream.destroyed).toBe(true);
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      stream.destroy();
      vi.useRealTimers();
    }
  });

  it.each([40, 1000])('settles silently closed adapter bodies without retaining their watchdog (%s ms)', async (budget) => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let releaseDestroy: (() => void) | undefined;
    const stream = new PassThrough({ emitClose: false, destroy(_error, callback) {
      releaseDestroy = () => callback(null);
    } });
    const onTimeout = vi.fn();
    const onSettled = vi.fn();
    try {
      trackAdapterResponseBody(stream, undefined, createRequestDeadline(budget)!, onTimeout, onSettled);
      stream.destroy();
      const assertion = expect(readResponseBody(stream, undefined)).rejects.toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' });
      await vi.advanceTimersByTimeAsync(10);
      releaseDestroy?.();
      expect(stream.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(budget === 40 ? 30 : 40);
      await assertion;
      expect(vi.getTimerCount()).toBe(0);
      expect(onTimeout).not.toHaveBeenCalled();
      expect(onSettled).toHaveBeenCalledOnce();
    } finally {
      if (!stream.closed) releaseDestroy?.();
      stream.destroy();
      vi.useRealTimers();
    }
  });

  it.each(['untimed', 'closed', 'pending'] as const)('rejects a destroyed body with suppressed close (%s)', async (mode) => {
    const bounded = mode !== 'untimed';
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let releaseDestroy: (() => void) | undefined;
    const stream = new PassThrough({ emitClose: false, destroy(_error, callback) {
      releaseDestroy = () => callback(null);
    } });
    try {
      stream.destroy();
      expect(stream.closed).toBe(false);
      if (bounded) trackAdapterResponseBody(stream, undefined, createRequestDeadline(100)!);
      let settled = false;
      const result = readResponseBody(stream, undefined).then(
        () => { throw new Error('Unexpected success'); },
        (error: unknown) => { settled = true; return error; }
      );
      if (mode !== 'pending') {
        releaseDestroy?.();
        releaseDestroy = undefined;
      }
      await vi.advanceTimersByTimeAsync(mode === 'pending' ? 100 : bounded ? 50 : 0);
      expect(stream.closed).toBe(mode !== 'pending');
      expect(settled).toBe(true);
      await expect(result).resolves.toMatchObject({
        code: mode === 'pending' ? AxiosError.ECONNABORTED : 'ERR_STREAM_PREMATURE_CLOSE'
      });
      if (mode === 'closed') {
        expect(stream.listenerCount('error')).toBe(0);
        expect(stream.listenerCount('close')).toBe(0);
      }
    } finally {
      releaseDestroy?.();
      stream.destroy();
      vi.useRealTimers();
    }
  });

  it.each([99, 101])('classifies a premature close at its observed time (%d ms)', async (elapsed) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const stream = new PassThrough();
    try {
      trackAdapterResponseBody(stream, undefined, createRequestDeadline(100)!);
      const result = readResponseBody(stream, undefined);
      const assertion = expect(result).rejects.toMatchObject({
        code: elapsed < 100 ? 'ERR_STREAM_PREMATURE_CLOSE' : AxiosError.ECONNABORTED
      });
      stream.once('close', () => clock.mockReturnValue(102));
      clock.mockReturnValue(elapsed);
      stream.destroy();
      await assertion;
    } finally {
      stream.destroy();
      clock.mockRestore();
    }
  });

  it.each([99, 101])('records buffered response completion at the raw end (%d ms)', (elapsed) => {
    const { request } = pendingRequest();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const deadline = createRequestDeadline(100);
      clock.mockReturnValue(elapsed);
      recordResponseCompletion(request, deadline);
      clock.mockReturnValue(102);
      if (elapsed < 100) {
        expect(getResponseCompletionFailure(request)).toBeUndefined();
      } else {
        expect(getResponseCompletionFailure(request)).toMatchObject({ code: AxiosError.ECONNABORTED });
      }
    } finally {
      clock.mockRestore();
    }
  });

  it('classifies an NTLM stream error at its observed time rather than the later retry', () => {
    const { request } = pendingRequest();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      observeOutgoingRequest(request, createRequestDeadline(100));
      clock.mockReturnValue(101);
      expect(getRequestDeadlineFailure(request, 99)).toBeUndefined();
      expect(getRequestDeadlineFailure(request, 100)).toMatchObject({ code: AxiosError.ECONNABORTED });
      expect(getRequestDeadlineFailure(request)).toMatchObject({ code: AxiosError.ECONNABORTED });
    } finally {
      clock.mockRestore();
      request.emit('close');
    }
  });

  it('classifies upload finish using a single clock sample', async () => {
    const { request } = pendingRequest();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const deadline = createRequestDeadline(100);
      const completion = observeOutgoingRequest(request, deadline);
      clock.mockReturnValueOnce(99).mockReturnValue(101);
      request.emit('finish');
      await expect(completion).resolves.toBeUndefined();
      await expect(waitForOutgoingRequest(request, undefined, deadline)).resolves.toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps a decoded stream bounded even after the raw response ends', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request } = pendingRequest();
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request, deadline);
      request.emit('finish');
      recordResponseCompletion(request, deadline);
      const stream = new PassThrough();
      const body = readResponseBody(stream, request);
      const assertion = expect(body).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await vi.advanceTimersByTimeAsync(99);
      expect(stream.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      expect(stream.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects at the deadline while decoder destruction is still pending', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    let releaseDestroy: (() => void) | undefined;
    const stream = new PassThrough({ destroy(error, callback) {
      releaseDestroy = () => callback(error);
    } });
    try {
      const { request } = pendingRequest();
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request, deadline);
      request.emit('finish');
      recordResponseCompletion(request, deadline);
      const result = readResponseBody(stream, request);
      let settled = false;
      const assertion = expect(result).rejects.toMatchObject({ code: AxiosError.ECONNABORTED })
        .then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(100);
      expect(releaseDestroy).toBeDefined();
      expect(settled).toBe(true);
      await assertion;
    } finally {
      releaseDestroy?.();
      stream.destroy();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('records an in-budget decoded end before unrelated work (listener already attached=%s)', async (earlier) => {
    const { request } = pendingRequest();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request, deadline);
      request.emit('finish');
      const stream = new PassThrough();
      const slowListener = () => { clock.mockReturnValue(101); };
      if (earlier) {
        stream.once('end', slowListener);
      }
      const result = readResponseBody(stream, request);
      if (!earlier) {
        stream.once('end', slowListener);
      }
      clock.mockReturnValue(99);
      stream.end('decoded');
      await expect(result).resolves.toEqual(Buffer.from('decoded'));
    } finally {
      clock.mockRestore();
    }
  });

  it.each([99, 101])('classifies a decoder failure at %dms against the original deadline', async (elapsed) => {
    const { request } = pendingRequest();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const stream = new PassThrough();
    const failure = new Error('decoder failed');
    try {
      observeOutgoingRequest(request, createRequestDeadline(100));
      request.emit('finish');
      const result = readResponseBody(stream, request);
      const assertion = elapsed < 100 ? expect(result).rejects.toBe(failure)
        : expect(result).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      stream.once('error', () => clock.mockReturnValue(101));
      clock.mockReturnValue(elapsed);
      stream.destroy(failure);
      await assertion;
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects decoded response completion after the transport deadline', async () => {
    const { request } = pendingRequest();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request, deadline);
      const stream = new PassThrough();
      recordResponseCompletion(request, deadline);
      const body = readResponseBody(stream, request);
      const assertion = expect(body).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      clock.mockReturnValue(101);
      stream.end('decoded');
      await assertion;
      request.emit('finish');
    } finally {
      clock.mockRestore();
    }
  });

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

  it('bounds an upload with unknown transport policy after a complete response', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request, destroy } = pendingRequest();
      const timeline: NetworkLogEntry[] = [];
      const waiting = waitForResponseUpload(request, undefined, timeline);
      await vi.advanceTimersByTimeAsync(RESPONSE_UPLOAD_GRACE_MS);
      await waiting;
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(timeline).toContainEqual(expect.objectContaining({ type: 'error', message: expect.stringContaining('timeout') }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the unfinished upload once an untimed response has ended', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request, destroy } = pendingRequest();
      const timeline: NetworkLogEntry[] = [];
      observeOutgoingRequest(request, null);
      recordResponseCompletion(request);
      const waiting = waitForResponseUpload(request, undefined, timeline);
      await vi.advanceTimersByTimeAsync(RESPONSE_UPLOAD_GRACE_MS);
      await waiting;
      expect(destroy).toHaveBeenCalledOnce();
      expect(timeline).toContainEqual(expect.objectContaining({ type: 'error', message: expect.stringContaining('timeout') }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an explicitly untimed upload alive beyond the response grace period', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { request, destroy } = pendingRequest();
      const timeline: NetworkLogEntry[] = [];
      observeOutgoingRequest(request, null);
      const waiting = waitForResponseUpload(request, undefined, timeline);
      await vi.advanceTimersByTimeAsync(RESPONSE_UPLOAD_GRACE_MS + 1);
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
  it.each([true, false])('shares one EOF timestamp only for the same stream (same=%s)', async (same) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const request = Object.create(ClientRequest.prototype) as ClientRequest;
    const decoded = new PassThrough();
    const raw = same ? decoded : new PassThrough();
    try {
      const deadline = createRequestDeadline(100);
      observeOutgoingRequest(request, deadline);
      decoded.once('end', () => {
        clock.mockReturnValue(101);
        recordResponseCompletion(request, deadline, raw);
      });
      const result = readResponseBody(decoded, request);
      clock.mockReturnValue(99);
      decoded.end('body');
      if (same) {
        await expect(result).resolves.toEqual(Buffer.from('body'));
      } else {
        await expect(result).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      }
    } finally {
      decoded.destroy();
      if (!same) raw.destroy();
      clock.mockRestore();
    }
  });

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
