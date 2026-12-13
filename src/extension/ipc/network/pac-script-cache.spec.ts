import { describe, expect, it, vi } from 'vitest';
import axios, { AxiosError } from 'axios';
import https from 'https';
import dns from 'dns';
import http from 'http';
import type { AddressInfo } from 'net';
import { proxyTestTls } from './proxy-test-tls.fixture';
import { getPacScript, invalidatePacScript, MAX_PAC_SCRIPT_BYTES, PacLoaderBusyError } from './pac-script-cache';
import { resolveProxyRoute } from './proxy-utils';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import * as fsPromises from 'fs/promises';
import { once } from 'events';
import { Readable } from 'stream';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { gzipSync } from 'zlib';
import { execFileSync } from 'child_process';
import { constants } from 'fs';

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();

  return { ...actual, open: vi.fn(actual.open) };
});

describe('PAC download cache', () => {
  it('shares local PAC entries across TLS policies and invalidates them together', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-trust-'));
    const file = join(directory, 'proxy.pac');
    const source = pathToFileURL(file).href;
    try {
      await writeFile(file, 'invalid PAC');
      const first = getPacScript(source, { rejectUnauthorized: true });
      const second = getPacScript(source, { rejectUnauthorized: false });
      expect(second).toBe(first);
      expect(await first).toBe('invalid PAC');

      invalidatePacScript(first);
      const repaired = 'function FindProxyForURL() { return "DIRECT"; }';
      await writeFile(file, repaired);
      const retry = getPacScript(source, { rejectUnauthorized: false });
      expect(retry).not.toBe(first);
      expect(getPacScript(source, { rejectUnauthorized: true })).toBe(retry);
      expect(await retry).toBe(repaired);
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it('deduplicates concurrent downloads, expires using monotonic time and retries failures', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const get = vi.spyOn(axios, 'get').mockResolvedValueOnce({ status: 200, data: Readable.from(['first']) })
      .mockRejectedValueOnce(new Error('download failed')).mockResolvedValueOnce({ status: 200, data: Readable.from(['second']) });
    const source = 'http://cache-ttl.example.test/proxy.pac';
    try {
      const results = await Promise.all([getPacScript(source, {}), getPacScript(source, {})]);
      expect(results).toEqual(['first', 'first']);
      expect(get).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 60 * 60 * 1000);
      expect(await getPacScript(source, {})).toBe('first');
      expect(get).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(await getPacScript(source, {})).toBeUndefined();
      expect(await getPacScript(source, {})).toBe('second');
      expect(get).toHaveBeenCalledTimes(3);
    } finally {
      get.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['EMFILE', 'ENFILE', 'ENOMEM', 'EAI_MEMORY', 'EADDRNOTAVAIL'])('rejects resource exhaustion %s for local and HTTP PAC sources', async (code) => {
    const error = Object.assign(new Error('resource exhausted'), { code });
    const open = vi.mocked(fsPromises.open).mockRejectedValueOnce(error);
    const get = vi.spyOn(axios, 'get').mockRejectedValueOnce(error);
    try {
      const local = pathToFileURL(join(tmpdir(), 'pac-resource-' + code + '.pac')).href;
      const remote = 'http://pac-resource-' + code.toLowerCase() + '.test/proxy.pac';
      await expect(getPacScript(local, {})).rejects.toBeInstanceOf(PacLoaderBusyError);
      await expect(getPacScript(remote, {})).rejects.toBeInstanceOf(PacLoaderBusyError);
      open.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
      get.mockResolvedValueOnce({ status: 200, data: Readable.from(['DIRECT']) });
      await expect(getPacScript(local, {})).resolves.toBeUndefined();
      await expect(getPacScript(remote, {})).resolves.toBe('DIRECT');
    } finally {
      open.mockReset();
      get.mockRestore();
    }
  });

  it.each([['ECONNREFUSED', 'EADDRNOTAVAIL'], ['EADDRNOTAVAIL', 'ECONNREFUSED'], ['ECONNREFUSED', 'ENETUNREACH'], ['ECONNREFUSED', 'ETIMEDOUT'], ['ETIMEDOUT', 'ECONNREFUSED']])(
    'classifies wrapped aggregate PAC connection failures (%s, %s)', async (first, second) => {
      const errors = [first, second].map((code) => Object.assign(new Error('connect failed'), { code }));
      const aggregate = Object.assign(new AggregateError(errors), { code: first });
      const wrapper = Object.assign(new AxiosError('connect failed', first), { cause: aggregate });
      // Error causes can be cyclic; the resource scan must still terminate.
      Object.assign(aggregate, { cause: wrapper });
      const get = vi.spyOn(axios, 'get').mockRejectedValueOnce(wrapper);
      try {
        const result = getPacScript('http://aggregate-' + first + '-' + second + '.test/proxy.pac', {});
        if (first === 'EADDRNOTAVAIL' || second === 'EADDRNOTAVAIL') {
          await expect(result).rejects.toBeInstanceOf(PacLoaderBusyError);
        } else if (first === 'ETIMEDOUT' || second === 'ETIMEDOUT') {
          await expect(result).rejects.toMatchObject({ code: 'ECONNABORTED' });
        } else {
          await expect(result).resolves.toBeUndefined();
        }
      } finally {
        get.mockRestore();
      }
    }
  );

  it('propagates native PAC read timeouts but retains ordinary missing-file fallback', async () => {
    const source = pathToFileURL(join(tmpdir(), 'pac-native-timeout.pac')).href;
    const error = Object.assign(new Error('native read timed out'), { code: 'ETIMEDOUT' });
    const open = vi.mocked(fsPromises.open).mockRejectedValueOnce(error);
    const get = vi.spyOn(axios, 'get').mockRejectedValueOnce(error);
    try {
      await expect(getPacScript(source, {})).rejects.toMatchObject({ code: 'ECONNABORTED' });
      await expect(getPacScript('http://pac-native-timeout.test/proxy.pac', {})).rejects.toMatchObject({ code: 'ECONNABORTED' });
      open.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
      await expect(getPacScript(source, {})).resolves.toBeUndefined();
    } finally {
      open.mockReset();
      get.mockRestore();
    }
  });

  it('bounds concurrent HTTP downloads and keeps timed-out reservations until the adapter settles', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const releases: Array<(value: any) => void> = [];
    const get = vi.spyOn(axios, 'get').mockImplementation(() => new Promise((resolve) => { releases.push(resolve); }));
    const source = (index: number) => 'http://pending-http-' + index + '.test/proxy.pac';
    try {
      const requests = Array.from({ length: 8 }, (_, index) => getPacScript(source(index), {}));
      const settled = Promise.allSettled(requests);
      await vi.advanceTimersByTimeAsync(0);
      expect(releases).toHaveLength(8);
      expect(getPacScript(source(0), {})).toBe(requests[0]);
      await expect(getPacScript(source(8), {})).rejects.toBeInstanceOf(PacLoaderBusyError);
      await vi.advanceTimersByTimeAsync(5000);
      expect((await settled).every((result) => result.status === 'rejected' && result.reason.code === 'ECONNABORTED')).toBe(true);
      await expect(getPacScript(source(8), {})).rejects.toBeInstanceOf(PacLoaderBusyError);
      releases[0]({ status: 200, data: Readable.from(['late']) });
      await vi.advanceTimersByTimeAsync(0);
      get.mockResolvedValueOnce({ status: 200, data: Readable.from(['retry']) });
      await expect(getPacScript(source(8), {})).resolves.toBe('retry');
    } finally {
      releases.forEach((release) => release({ status: 200, data: Readable.from(['late']) }));
      await vi.advanceTimersByTimeAsync(0);
      get.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['ENOMEM', 'EAI_MEMORY'])('rejects %s from the PAC DNS lookup through the HTTP adapter', async (code) => {
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((_host, _options, callback) => {
      process.nextTick(() => callback(Object.assign(new Error('out of memory'), { code })));
    }) as typeof dns.lookup);
    try {
      await expect(getPacScript('http://dns-' + code.toLowerCase().replace('_', '-') + '.test/pac', {}))
        .rejects.toBeInstanceOf(PacLoaderBusyError);
      expect(lookup).toHaveBeenCalledOnce();
    } finally {
      lookup.mockRestore();
    }
  });

  it('retains HTTP reservations after cancellation until native PAC lookups complete', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const releases: Array<() => void> = [];
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((_host, _options, callback) => {
      releases.push(() => callback(Object.assign(new Error('temporary'), { code: 'EAI_AGAIN' })));
    }) as typeof dns.lookup);
    const source = (index: number) => 'http://pending-dns-' + index + '.test/proxy.pac';
    try {
      const requests = Array.from({ length: 8 }, (_, index) => getPacScript(source(index), {}));
      const results = Promise.allSettled(requests);
      await vi.advanceTimersByTimeAsync(0);
      expect(releases).toHaveLength(8);
      await vi.advanceTimersByTimeAsync(5000);
      expect((await results).every((r) => r.status === 'rejected' && r.reason.code === 'ECONNABORTED')).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      await expect(getPacScript(source(8), {})).rejects.toBeInstanceOf(PacLoaderBusyError);
      expect(lookup).toHaveBeenCalledTimes(8);
      releases.shift()!();
      await vi.advanceTimersByTimeAsync(0);
      const retry = getPacScript(source(8), {});
      const failure = expect(retry).rejects.toMatchObject({ code: 'EAI_AGAIN' });
      await vi.advanceTimersByTimeAsync(0);
      expect(lookup).toHaveBeenCalledTimes(9);
      releases.pop()!();
      await failure;
    } finally {
      releases.forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);
      lookup.mockRestore();
      vi.useRealTimers();
    }
  });

  it('applies the configured TLS trust after an HTTP-to-HTTPS redirect', async () => {
    const script = 'function FindProxyForURL() { return "DIRECT"; }';
    // Mimic VS Code replacing the caller's agent without carrying its TLS options.
    const replacementAgent = new https.Agent();
    const request = https.request;
    const secure = https.createServer(proxyTestTls, (_req, res) => res.end(script));
    const plain = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'https://127.0.0.1:' + (secure.address() as AddressInfo).port + '/proxy.pac' });
      res.end();
    });
    const replacement = vi.spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, callback: (response: http.IncomingMessage) => void) =>
      request({ ...options, agent: replacementAgent }, callback)) as typeof https.request);
    try {
      secure.listen(0, '127.0.0.1');
      await once(secure, 'listening');
      plain.listen(0, '127.0.0.1');
      await once(plain, 'listening');
      const source = 'http://127.0.0.1:' + (plain.address() as AddressInfo).port + '/proxy.pac';
      await expect(getPacScript(source, { rejectUnauthorized: true })).rejects.toMatchObject({ code: 'ERR_PAC_CERTIFICATE' });
      expect(await getPacScript(source, { rejectUnauthorized: true, ca: proxyTestTls.cert })).toBe(script);
      await expect(getPacScript(source, { rejectUnauthorized: false })).rejects.toMatchObject({ code: 'ERR_PAC_CERTIFICATE' });
      const directSource = 'https://127.0.0.1:' + (secure.address() as AddressInfo).port + '/direct.pac';
      await expect(getPacScript(directSource, { rejectUnauthorized: true })).rejects.toMatchObject({ code: 'ERR_PAC_CERTIFICATE' });
      expect(await getPacScript(directSource, { rejectUnauthorized: true, ca: proxyTestTls.cert })).toBe(script);
      await expect(getPacScript(directSource, { rejectUnauthorized: false, cert: 'not-a-pac-client-certificate', key: 'not-a-pac-client-key' }))
        .rejects.toMatchObject({ code: 'ERR_PAC_CERTIFICATE' });
      expect(replacement).toHaveBeenCalledTimes(6);
      for (const [options] of replacement.mock.calls) {
        expect(options).not.toHaveProperty('cert');
        expect(options).not.toHaveProperty('key');
        const originalOptions = (options as https.RequestOptions).agent;
        if (originalOptions instanceof https.Agent) {
          expect(originalOptions.options).not.toHaveProperty('cert');
          expect(originalOptions.options).not.toHaveProperty('key');
        }
      }
    } finally {
      replacement.mockRestore();
      replacementAgent.destroy();
      plain.closeAllConnections();
      secure.closeAllConnections();
      await Promise.all([plain, secure].filter((server) => server.listening).map((server) =>
        new Promise<void>((resolve) => server.close(() => resolve()))));
    }
  }, 10000);

  it('bounds redirect hops and rejects missing or unsupported redirect targets', async () => {
    const get = vi.spyOn(axios, 'get').mockImplementation(async () => ({ status: 302, headers: { location: '/next.pac' }, data: Readable.from([]) }));
    try {
      expect(await getPacScript('http://redirect-limit.example.test/proxy.pac', {})).toBeUndefined();
      expect(get).toHaveBeenCalledTimes(4);
      get.mockClear();
      get.mockResolvedValue({ status: 302, headers: {}, data: Readable.from([]) });
      expect(await getPacScript('http://redirect-missing.example.test/proxy.pac', {})).toBeUndefined();
      expect(get).toHaveBeenCalledTimes(1);
      get.mockClear();
      const open = vi.mocked(fsPromises.open).mockClear();
      get.mockResolvedValue({ status: 302, headers: { location: pathToFileURL(join(tmpdir(), 'redirect-target.pac')).href }, data: Readable.from([]) });
      expect(await getPacScript('http://redirect-protocol.example.test/proxy.pac', {})).toBeUndefined();
      expect(get).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
  });


  it('retains PAC URL credentials across same-origin redirects but not cross-origin redirects', async () => {
    const script = 'function FindProxyForURL() { return "DIRECT"; }';
    const authorization = 'Basic ' + Buffer.from('pac-user:pac-pass').toString('base64');
    const observed: Array<string | undefined> = [];
    const crossOrigin = http.createServer((req, res) => {
      observed.push(req.headers.authorization);
      res.end(script);
    });
    const sameOrigin = http.createServer((req, res) => {
      observed.push(req.headers.authorization);
      if (req.headers.authorization !== authorization) {
        res.writeHead(401);
        res.end();

        return;
      }
      const base = 'http://127.0.0.1:' + (sameOrigin.address() as AddressInfo).port;
      if (req.url === '/start.pac') {
        res.writeHead(302, { Location: base + '/next.pac' });
        res.end();
      } else if (req.url === '/next.pac') {
        res.writeHead(302, { Location: '/final.pac' });
        res.end();
      } else if (req.url === '/cross.pac') {
        res.writeHead(302, { Location: 'http://127.0.0.1:' + (crossOrigin.address() as AddressInfo).port + '/final.pac' });
        res.end();
      } else {
        res.end(script);
      }
    });
    try {
      crossOrigin.listen(0, '127.0.0.1');
      await once(crossOrigin, 'listening');
      sameOrigin.listen(0, '127.0.0.1');
      await once(sameOrigin, 'listening');
      const source = 'http://pac-user:pac-pass@127.0.0.1:' + (sameOrigin.address() as AddressInfo).port;
      expect(await getPacScript(source + '/start.pac', {})).toBe(script);
      expect(observed).toEqual([authorization, authorization, authorization]);
      observed.length = 0;
      expect(await getPacScript(source + '/cross.pac', {})).toBe(script);
      expect(observed).toEqual([authorization, undefined]);
    } finally {
      for (const server of [sameOrigin, crossOrigin]) server.closeAllConnections?.();
      await Promise.all([sameOrigin, crossOrigin].map((server) =>
        new Promise<void>((resolve) => server.close(() => resolve()))));
    }
  });

  it.skipIf(process.platform === 'win32')('rejects a FIFO without waiting for a writer', async (context) => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-fifo-'));
    const open = vi.mocked(fsPromises.open);
    try {
      const fifo = join(directory, 'proxy.pac');
      try {
        execFileSync('mkfifo', [fifo]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          context.skip();

          return;
        }
        throw error;
      }
      const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      open.mockClear().mockImplementationOnce((path, flags, mode) => {
        // Never start a potentially blocking FIFO open, even on regression.
        if (typeof flags !== 'number' || !(flags & constants.O_NONBLOCK)) {
          return Promise.reject(new Error('FIFO open must be nonblocking'));
        }

        return actual.open(path, flags, mode);
      });
      expect(await getPacScript(pathToFileURL(fifo).href, {})).toBeUndefined();
      expect(open).toHaveBeenCalledTimes(1);
      const flags = open.mock.calls[0][1];
      expect(typeof flags).toBe('number');
      expect(Number(flags) & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
    } finally {
      open.mockReset();
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 5000);

  it('assembles repeated short reads into one bounded local PAC buffer', async () => {
    const script = Buffer.from('function FindProxyForURL() { return "DIRECT"; }');
    const buffers = new Set<Buffer>();
    let offset = 0;
    const read = vi.fn(async (buffer: Buffer, start: number) => {
      buffers.add(buffer);
      const bytesRead = Math.min(2, script.length - offset);
      script.copy(buffer, start, offset, offset + bytesRead);
      offset += bytesRead;

      return { bytesRead, buffer };
    });
    const close = vi.fn(async () => undefined);
    const open = vi.mocked(fsPromises.open).mockResolvedValueOnce({
      stat: async () => ({ isFile: () => true, size: script.length }), read, close
    } as unknown as Awaited<ReturnType<typeof fsPromises.open>>);
    try {
      await expect(getPacScript(pathToFileURL(join(tmpdir(), 'bruno-short-pac-reads.pac')).href, {})).resolves.toBe(script.toString());
      expect(buffers.size).toBe(1);
      expect(read.mock.calls[0][0].length).toBe(MAX_PAC_SCRIPT_BYTES + 1);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      open.mockReset();
    }
  });

  it('bounds a stalled local read and closes the handle after late settlement', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    let finishRead!: (value: { bytesRead: number; buffer: Buffer }) => void;
    const read = vi.fn(() => new Promise<{ bytesRead: number; buffer: Buffer }>((resolve) => {
      finishRead = resolve;
    }));
    let finishClose!: () => void;
    const close = vi.fn(() => new Promise<void>((resolve) => { finishClose = resolve; }));
    const open = vi.mocked(fsPromises.open).mockClear().mockResolvedValueOnce({
      stat: async () => ({ isFile: () => true, size: 0 }), read, close
    } as unknown as Awaited<ReturnType<typeof fsPromises.open>>);
    try {
      const pending = getPacScript(pathToFileURL(join(tmpdir(), 'bruno-stalled-read.pac')).href, {});
      const timedOut = expect(pending).rejects.toMatchObject({ code: 'ECONNABORTED' });
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      // Advance the monotonic clock without running the deadline timer: the
      // existing cache entry must not override its expired reservation.
      const clock = vi.spyOn(performance, 'now').mockReturnValue(5001);
      try {
        let outcome: unknown;
        const second = getPacScript(pathToFileURL(join(tmpdir(), 'bruno-stalled-read.pac')).href, {});
        void second.then(() => { outcome = 'unexpected success'; }, (error: unknown) => { outcome = error; });
        // Flush promise continuations without advancing the frozen deadline.
        await vi.advanceTimersByTimeAsync(0);
        expect(outcome).toBeInstanceOf(PacLoaderBusyError);
      } finally {
        clock.mockRestore();
      }
      await vi.advanceTimersByTimeAsync(5000);
      await timedOut;
      expect(close).not.toHaveBeenCalled();
      const source = pathToFileURL(join(tmpdir(), 'bruno-stalled-read.pac')).href;
      // The native read still owns its reservation, even after the caller's
      // deadline. Both trust keys must fail busy instead of returning DIRECT.
      await expect(getPacScript(source, { rejectUnauthorized: false })).rejects.toBeInstanceOf(PacLoaderBusyError);
      await expect(getPacScript(source, {})).rejects.toMatchObject({ code: 'EBUSY' });
      expect(open).toHaveBeenCalledTimes(1);
      finishRead({ bytesRead: 0, buffer: Buffer.alloc(0) });
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledTimes(1);
      await expect(getPacScript(source, {})).rejects.toMatchObject({ code: 'EBUSY' });
      finishClose();
      await vi.advanceTimersByTimeAsync(0);
      const retryClose = vi.fn(async () => undefined);
      const script = Buffer.from('function FindProxyForURL() { return "DIRECT"; }');
      const retryRead = vi.fn().mockImplementationOnce((buffer: Buffer) => {
        script.copy(buffer);

        return Promise.resolve({ bytesRead: script.length, buffer });
      }).mockResolvedValue({ bytesRead: 0 });
      open.mockResolvedValueOnce({
        stat: async () => ({ isFile: () => true, size: script.length }), read: retryRead, close: retryClose
      } as unknown as Awaited<ReturnType<typeof fsPromises.open>>);
      expect(await getPacScript(source, {})).toBe(script.toString());
      expect(retryClose).toHaveBeenCalledTimes(1);
    } finally {
      finishRead?.({ bytesRead: 0, buffer: Buffer.alloc(0) });
      await vi.advanceTimersByTimeAsync(0);
      finishClose?.();
      await vi.advanceTimersByTimeAsync(0);
      open.mockReset();
      vi.useRealTimers();
    }
  });

  it('rejects a saturated local loader and retries after a slot is released', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-saturated-'));
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const open = vi.mocked(fsPromises.open).mockClear();
    const releases: Array<(value: { bytesRead: number; buffer: Buffer }) => void> = [];
    const close = vi.fn(async () => undefined);
    const handle = () => ({
      stat: async () => ({ isFile: () => true, size: 0 }),
      read: () => new Promise((resolve) => { releases.push(resolve); }),
      close
    }) as unknown as Awaited<ReturnType<typeof fsPromises.open>>;
    open.mockResolvedValueOnce(handle()).mockResolvedValueOnce(handle());
    const sources = ['a', 'b', 'c'].map((name) => pathToFileURL(join(directory, name)).href);
    try {
      const pending = sources.slice(0, 2).map((source) => getPacScript(source, {}));
      const timeouts = Promise.all(pending.map((promise) => expect(promise).rejects.toMatchObject({ code: 'ECONNABORTED' })));
      await vi.advanceTimersByTimeAsync(0);
      expect(releases).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(5000);
      await timeouts;
      await expect(getPacScript(sources[0], {})).rejects.toBeInstanceOf(PacLoaderBusyError);
      await expect(getPacScript(sources[2], {})).rejects.toBeInstanceOf(PacLoaderBusyError);
      await expect(resolveProxyRoute(new URL('https://example.test'), 'system', undefined,
        { pac_url: sources[2] })).rejects.toBeInstanceOf(PacLoaderBusyError);
      expect(open).toHaveBeenCalledTimes(2);
      releases[0]({ bytesRead: 0, buffer: Buffer.alloc(0) });
      await vi.advanceTimersByTimeAsync(0);
      await writeFile(join(directory, 'c'), 'function FindProxyForURL() { return "DIRECT"; }');
      await expect(getPacScript(sources[2], {})).resolves.toContain('DIRECT');
      expect(open).toHaveBeenCalledTimes(3);
    } finally {
      releases.forEach((release) => release({ bytesRead: 0, buffer: Buffer.alloc(0) }));
      await vi.advanceTimersByTimeAsync(0);
      open.mockReset();
      vi.useRealTimers();
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('loads a local PAC with an uppercase URL scheme', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-scheme-'));
    try {
      const file = join(directory, 'proxy.pac');
      const script = 'function FindProxyForURL() { return "DIRECT"; }';
      await writeFile(file, script);
      expect(await getPacScript(pathToFileURL(file).href.replace(/^file:/, 'FILE:'), {})).toBe(script);
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('bounds local PAC bytes and retries an oversized file after correction', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-size-'));
    try {
      const file = join(directory, 'proxy.pac');
      const source = pathToFileURL(file).href;
      await writeFile(file, Buffer.alloc(MAX_PAC_SCRIPT_BYTES + 1, 97));
      expect(await getPacScript(source, {})).toBeUndefined();
      const script = 'function FindProxyForURL() { return "DIRECT"; }\n//';
      const valid = script + 'a'.repeat(MAX_PAC_SCRIPT_BYTES - Buffer.byteLength(script));
      await writeFile(file, valid);
      expect(await getPacScript(source, {})).toBe(valid);
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it.each(['chunked', 'gzip'] as const)('rejects oversized %s PAC responses before caching', async (encoding) => {
    let requests = 0;
    const server = http.createServer((_req, res) => {
      requests++;
      if (requests === 1) {
        const oversized = Buffer.alloc(MAX_PAC_SCRIPT_BYTES + 1, 97);
        if (encoding === 'gzip') {
          res.writeHead(200, { 'Content-Encoding': 'gzip' });
          res.end(gzipSync(oversized));
        } else {
          res.writeHead(200);
          res.write(oversized.subarray(0, MAX_PAC_SCRIPT_BYTES));
          res.end(oversized.subarray(MAX_PAC_SCRIPT_BYTES));
        }
      } else {
        res.end('function FindProxyForURL() { return "DIRECT"; }');
      }
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const source = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/proxy.pac';
      expect(await getPacScript(source, {})).toBeUndefined();
      expect(await getPacScript(source, {})).toBe('function FindProxyForURL() { return "DIRECT"; }');
      expect(requests).toBe(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('follows redirect headers without waiting for an unfinished redirect body', async () => {
    const script = 'function FindProxyForURL() { return "DIRECT"; }';
    let closed = false;
    const server = http.createServer((req, res) => {
      if (req.url === '/start.pac') {
        res.once('close', () => {
          closed = true;
        });
        res.writeHead(302, { Location: '/final.pac' });
        res.write('redirect body deliberately left open');
      } else {
        res.end(script);
      }
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const source = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/start.pac';
      expect(await getPacScript(source, {})).toBe(script);
      await vi.waitFor(() => expect(closed).toBe(true));
    } finally {
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }, 8000);

  it('closes an oversized streaming PAC response before the download deadline', async () => {
    let requests = 0;
    let closed = false;
    const server = http.createServer((_req, res) => {
      requests++;
      if (requests === 1) {
        res.once('close', () => {
          closed = true;
        });
        res.write(Buffer.alloc(MAX_PAC_SCRIPT_BYTES + 1, 97));
        // Deliberately do not end: the size limit must stop the client.
      } else {
        res.end('function FindProxyForURL() { return "DIRECT"; }');
      }
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const source = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/stream.pac';
      const pending = getPacScript(source, {});
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 3000 });
      await expect(pending).resolves.toBeUndefined();
      expect(await getPacScript(source, {})).toBe('function FindProxyForURL() { return "DIRECT"; }');
      expect(requests).toBe(2);
    } finally {
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }, 8000);

  it('separates TLS trust policies', async () => {
    const get = vi.spyOn(axios, 'get').mockImplementation(async () => ({ status: 200, data: Readable.from(['script']) }));
    const source = 'https://cache-tls.example.test/proxy.pac';
    try {
      await getPacScript(source, { ca: 'ca-one', rejectUnauthorized: true });
      await getPacScript(source, { ca: 'ca-one', rejectUnauthorized: false });
      await getPacScript(source, { ca: 'ca-two', rejectUnauthorized: true });
      await getPacScript(source, { ca: 'ca-one', rejectUnauthorized: true });
      expect(get).toHaveBeenCalledTimes(2);
      const agents = get.mock.calls.map(([, config]) => config.httpsAgent as https.Agent);
      expect(agents.map((agent) => agent.options.rejectUnauthorized)).toEqual([true, true]);
      expect(agents.map((agent) => agent.options.ca)).toEqual(['ca-one', 'ca-two']);
      for (const [, config] of get.mock.calls) {
        expect(config).toMatchObject({ proxy: false, maxRedirects: 0, responseType: 'stream', transport: { request: expect.any(Function) } });
        expect(config.timeout).toBeGreaterThan(0);
        expect(config.timeout).toBeLessThanOrEqual(5000);
      }
    } finally {
      get.mockRestore();
    }
  });
});
