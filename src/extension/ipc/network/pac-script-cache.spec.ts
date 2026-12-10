import { describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import https from 'https';
import http from 'http';
import type { AddressInfo } from 'net';
import { proxyTestTls } from './proxy-test-tls.fixture';
import { getPacScript, MAX_PAC_SCRIPT_BYTES, PacLoaderBusyError } from './pac-script-cache';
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
      expect(await getPacScript(source, { rejectUnauthorized: true })).toBeUndefined();
      expect(await getPacScript(source, { rejectUnauthorized: true, ca: proxyTestTls.cert })).toBe(script);
      expect(await getPacScript(source, { rejectUnauthorized: false })).toBe(script);
      const directSource = 'https://127.0.0.1:' + (secure.address() as AddressInfo).port + '/direct.pac';
      expect(await getPacScript(directSource, { rejectUnauthorized: true })).toBeUndefined();
      expect(await getPacScript(directSource, { rejectUnauthorized: true, ca: proxyTestTls.cert })).toBe(script);
      expect(await getPacScript(directSource, { rejectUnauthorized: false, cert: 'not-a-pac-client-certificate', key: 'not-a-pac-client-key' })).toBe(script);
      expect(replacement).toHaveBeenCalledTimes(6);
      for (const [options] of replacement.mock.calls) {
        expect(options).not.toHaveProperty('cert');
        expect(options).not.toHaveProperty('key');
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
      get.mockResolvedValue({ status: 302, headers: { location: 'file:///etc/passwd' }, data: Readable.from([]) });
      expect(await getPacScript('http://redirect-protocol.example.test/proxy.pac', {})).toBeUndefined();
      expect(get).toHaveBeenCalledTimes(1);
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

  it('bounds a stalled local read and closes the handle after late settlement', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    let finishRead!: (value: { bytesRead: number; buffer: Buffer }) => void;
    const read = vi.fn(() => new Promise<{ bytesRead: number; buffer: Buffer }>((resolve) => {
      finishRead = resolve;
    }));
    const close = vi.fn(async () => undefined);
    const open = vi.mocked(fsPromises.open).mockClear().mockResolvedValueOnce({
      stat: async () => ({ isFile: () => true, size: 0 }), read, close
    } as unknown as Awaited<ReturnType<typeof fsPromises.open>>);
    try {
      const pending = getPacScript(pathToFileURL(join(tmpdir(), 'bruno-stalled-read.pac')).href, {});
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(pending).resolves.toBeUndefined();
      expect(close).not.toHaveBeenCalled();
      const source = pathToFileURL(join(tmpdir(), 'bruno-stalled-read.pac')).href;
      // A different trust key and expired result cannot start another local read.
      expect(await getPacScript(source, { rejectUnauthorized: false })).toBeUndefined();
      expect(await getPacScript(source, {})).toBeUndefined();
      expect(open).toHaveBeenCalledTimes(1);
      finishRead({ bytesRead: 0, buffer: Buffer.alloc(0) });
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledTimes(1);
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
      await vi.advanceTimersByTimeAsync(0);
      expect(releases).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(Promise.all(pending)).resolves.toEqual([undefined, undefined]);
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
      expect(get).toHaveBeenCalledTimes(3);
      const agents = get.mock.calls.map(([, config]) => config.httpsAgent as https.Agent);
      expect(agents.map((agent) => agent.options.rejectUnauthorized)).toEqual([true, false, true]);
      expect(agents.map((agent) => agent.options.ca)).toEqual(['ca-one', 'ca-one', 'ca-two']);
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
