import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { createRequestAgent, getSystemProxyConfig, resolveProxyRoute } from './proxy-utils';
import { AxiosError } from 'axios';
import http from 'http';
import net from 'net';
import { once } from 'events';
import type { AddressInfo } from 'net';
import { createRequestDeadline } from './request-lifecycle';
import type { Worker, WorkerOptions } from 'worker_threads';
import { discoverSystemProxy } from './system-proxy-discovery';

vi.mock('./system-proxy-discovery', () => ({
  discoverSystemProxy: vi.fn(async () => ({ no_proxy: 'printer' }))
}));

// Observe real worker startup and exit, without adding test hooks to production.
const workers = vi.hoisted(() => [] as Array<{ worker: Worker; url: string; online: boolean; exited: boolean }>);
// Block the sibling before PAC evaluation, not just before result delivery.
const evaluationGate = vi.hoisted(() => ({ url: '', buffer: undefined as SharedArrayBuffer | undefined }));
const terminationGate = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined, started: false }));
vi.mock('worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('worker_threads')>();
  class ObservedWorker extends actual.Worker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      const url = String(options?.workerData?.requestUrl);
      const gate = url === evaluationGate.url ? evaluationGate.buffer : undefined;
      super(gate ? 'const { workerData } = require("worker_threads"); Atomics.wait(new Int32Array(workerData.gate), 0, 0); require(workerData.filename);' : filename,
        gate ? { ...options, eval: true, workerData: { ...options?.workerData, gate, filename: String(filename) } } : options);
      const record = { worker: this, url, online: false, exited: false };
      workers.push(record);
      this.once('online', () => {
        record.online = true;
      });
      this.once('exit', () => {
        record.exited = true;
      });
    }

    override async terminate(): Promise<number> {
      const gate = terminationGate.wait;
      const termination = super.terminate();
      if (gate) {
        terminationGate.started = true;
        await gate;
      }

      return termination;
    }
  }

  return { ...actual, Worker: ObservedWorker };
});

// Existing URL assertions exercise endpoint parsing and bypass behavior. Route
// policy assertions below also distinguish an explicit DIRECT from delegation.
const resolveProxyUrl = async (...args: Parameters<typeof resolveProxyRoute>): Promise<URL | undefined> => {
  const route = await resolveProxyRoute(...args);

  return route.kind === 'proxy' ? route.url : undefined;
};

describe('proxy routing using the shared requests package', () => {
  it('preserves scheme-less environment routing without rewriting explicit schemes', async () => {
    const names = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
    const clearNames = process.platform === 'win32' ? names : [...names, ...names.map((name) => name.toUpperCase())];
    for (const name of clearNames) {
      vi.stubEnv(name, '');
    }
    try {
      const httpsKey = process.platform === 'win32' ? 'https_proxy' : 'HTTPS_PROXY';
      const allKey = process.platform === 'win32' ? 'all_proxy' : 'ALL_PROXY';
      vi.stubEnv('http_proxy', 'plain.example:8080');
      vi.stubEnv(httpsKey, 'secure.example:8443');
      vi.stubEnv(allKey, 'fallback.example:8888');
      let finishDiscovery!: (snapshot: { no_proxy: string }) => void;
      vi.mocked(discoverSystemProxy).mockImplementationOnce(() => new Promise((resolve) => { finishDiscovery = resolve; }));
      const first = getSystemProxyConfig();
      expect(getSystemProxyConfig(new URL('https://example.test'))).toBe(first);
      expect(getSystemProxyConfig(new URL('http://printer/'))).toBe(first);
      expect(getSystemProxyConfig()).toBe(first);
      finishDiscovery({ no_proxy: 'printer' });
      let system = await first;
      expect(getSystemProxyConfig()).toBe(first);
      expect(system.http_proxy).toBe('http://plain.example:8080');
      expect(system.https_proxy).toBe('https://secure.example:8443');
      expect(system.no_proxy).toBe('printer');

      vi.stubEnv('no_proxy', ' , ;  ');
      const refreshed = getSystemProxyConfig();
      expect(getSystemProxyConfig(new URL('http://printer/'))).toBe(refreshed);
      expect((await refreshed).no_proxy).toBe('printer');
      vi.stubEnv('no_proxy', 'current.test');
      expect((await getSystemProxyConfig()).no_proxy).toBe('current.test');
      vi.stubEnv('no_proxy', '');
      const restored = getSystemProxyConfig();
      expect(getSystemProxyConfig(new URL('http://printer/'))).toBe(restored);
      expect((await restored).no_proxy).toBe('printer');

      // Removing a bypass while its masked discovery is still pending must
      // also wait for the new OS snapshot, rather than selecting a proxy.
      let finishMasked!: (snapshot: { no_proxy: string }) => void;
      vi.mocked(discoverSystemProxy).mockImplementationOnce(() => new Promise((resolve) => { finishMasked = resolve; }));
      vi.stubEnv('no_proxy', 'pending.test');
      const masked = getSystemProxyConfig();
      vi.stubEnv('no_proxy', '');
      const unmasked = getSystemProxyConfig();
      try {
        expect(getSystemProxyConfig(new URL('http://printer/'))).toBe(unmasked);
        expect((await unmasked).no_proxy).toBe('printer');
      } finally {
        finishMasked({ no_proxy: 'pending.test' });
        await masked;
      }

      vi.stubEnv(httpsKey, 'http://proxy.example:8080/path');
      const invalid = getSystemProxyConfig();
      expect(getSystemProxyConfig(new URL('https://example.test'))).toBe(invalid);
      await invalid;

      vi.stubEnv(httpsKey, ' http://secure.example:8443 ');
      system = await getSystemProxyConfig();
      expect(system.https_proxy).toBe('http://secure.example:8443');

      vi.stubEnv('http_proxy', '   ');
      vi.stubEnv(httpsKey, '   ');
      system = await getSystemProxyConfig();
      expect(system.http_proxy).toBe('http://fallback.example:8888');
      expect(system.https_proxy).toBe('https://fallback.example:8888');

      vi.stubEnv(allKey, 'socks5h://fallback.example:1080');
      system = await getSystemProxyConfig();
      expect(system.http_proxy).toBe('socks5h://fallback.example:1080');
      expect(system.https_proxy).toBe('socks5h://fallback.example:1080');
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('does not discard a known PAC on an environment-only discovery failure', async () => {
    const discover = vi.mocked(discoverSystemProxy);
    try {
      vi.stubEnv('http_proxy', 'http://first.test:8080');
      discover.mockResolvedValueOnce({ pac_url: 'https://pac.test/proxy.pac', source: 'system' });
      expect((await getSystemProxyConfig()).pac_url).toBe('https://pac.test/proxy.pac');
      vi.stubEnv('http_proxy', 'http://next.test:8080');
      discover.mockResolvedValueOnce({ source: 'environment' });
      await expect(getSystemProxyConfig(new URL('http://example.test'))).rejects.toThrow('discovery failed');
      discover.mockResolvedValueOnce({ source: 'system', pac_url: null });
      expect((await getSystemProxyConfig()).pac_url).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('applies Windows wildcard bypass only to OS-provided patterns', async () => {
    const system = { http_proxy: 'http://proxy.test:8080', no_proxy: 'printer*', windowsBypass: true };
    const printer = new URL('http://printer1/');
    expect(await resolveProxyRoute(printer, 'system', undefined, system)).toEqual({ kind: 'direct' });
    expect((await resolveProxyRoute(new URL('http://unrelated.test/'), 'system', undefined, system)).kind).toBe('proxy');
    expect((await resolveProxyRoute(printer, 'system', undefined, { ...system, windowsBypass: false })).kind).toBe('proxy');
    const ipSystem = { ...system, no_proxy: '192.168.*' };
    expect(await resolveProxyRoute(new URL('http://192.168.1.10/'), 'system', undefined, ipSystem)).toEqual({ kind: 'direct' });
    expect((await resolveProxyRoute(new URL('http://192.169.1.10/'), 'system', undefined, ipSystem)).kind).toBe('proxy');
    expect((await resolveProxyRoute(new URL('http://192.168.1.10/'), 'system', undefined, { ...ipSystem, windowsBypass: false })).kind).toBe('proxy');
  });

  it('distinguishes no system route from explicit direct routing', async () => {
    const target = new URL('https://example.test');
    expect(await resolveProxyRoute(target, 'system', undefined, {})).toEqual({ kind: 'vscode-managed' });
    expect(await resolveProxyRoute(target, 'system', undefined, { http_proxy: 'http://proxy.test' })).toEqual({ kind: 'vscode-managed' });
    expect(await resolveProxyRoute(target, 'system', undefined, { https_proxy: ' ' })).toEqual({ kind: 'vscode-managed' });
    expect(await resolveProxyRoute(target, 'off')).toEqual({ kind: 'direct' });
    expect(await resolveProxyRoute(target, 'system', undefined, { no_proxy: 'example.test' })).toEqual({ kind: 'direct' });
    expect(await resolveProxyRoute(target, 'on', { hostname: 'proxy.test', bypassProxy: 'example.test' })).toEqual({ kind: 'direct' });
    expect(await resolveProxyRoute(target, 'system', undefined, { https_proxy: 'http://proxy.test' }))
      .toEqual({ kind: 'proxy', url: new URL('http://proxy.test') });
  });
  it('rejects missing hosts and uses protocol defaults rather than the old 8080 fallback', async () => {
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on', {})).rejects.toThrow('Invalid proxy configuration');
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on')).rejects.toThrow('Invalid proxy configuration');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: 'proxy.example.com' }))?.href)
      .toBe('http://proxy.example.com/');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: 'proxy.example.com', port: '' }))?.href)
      .toBe('http://proxy.example.com/');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: 'proxy.example.com', port: '8080' }))?.href)
      .toBe('http://proxy.example.com:8080/');
  });

  it.each([
    ['http', 80],
    ['https', 443],
    ['socks4', 1080],
    ['socks5', 1080]
  ] as const)('uses %s default port %d for a blank port and preserves explicit ports', async (protocol, expectedPort) => {
    const target = new URL('https://example.test');
    for (const port of [undefined, null, '', 8080, '8443']) {
      const proxy = await resolveProxyUrl(target, 'on', { protocol, hostname: 'proxy.example.com', port });
      expect(proxy?.hostname).toBe('proxy.example.com');
      const agent = createRequestAgent(target, proxy, {});
      try {
        const connectionPort = agent instanceof SocksProxyAgent
          ? agent.proxy.port
          : (agent as unknown as { connectOpts: { port: number } }).connectOpts.port;
        expect(connectionPort).toBe(port == null || port === '' ? expectedPort : Number(port));
      } finally {
        agent.destroy();
      }
    }
  });

  it('encodes credentials and respects disabled auth', async () => {
    const target = new URL('https://example.com');
    const proxy = await resolveProxyUrl(target, 'on', {
      hostname: 'proxy.example.com', port: 8080, auth: { username: 'a@b', password: 'x:y' }
    });
    expect(proxy?.href).toBe('http://a%40b:x%3Ay@proxy.example.com:8080/');
    expect((await resolveProxyUrl(target, 'on', {
      hostname: '::1', auth: { disabled: true, username: 'user', password: 'secret' }
    }))?.href).toBe('http://[::1]/');
  });

  it('uses the matching system protocol and honours bypass rules', async () => {
    const system = { http_proxy: 'http://plain:8080', https_proxy: 'http://secure:8081', no_proxy: 'localhost,.internal.example.com' };
    expect((await resolveProxyUrl(new URL('http://example.com'), 'system', undefined, system))?.hostname).toBe('plain');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'system', undefined, system))?.hostname).toBe('secure');
    expect(await resolveProxyUrl(new URL('https://api.internal.example.com'), 'system', undefined, system)).toBeUndefined();
    expect(await resolveProxyUrl(new URL('https://example.com'), 'off', undefined, system)).toBeUndefined();
    expect(await resolveProxyUrl(new URL('https://example.com'), 'system', undefined, { http_proxy: system.http_proxy })).toBeUndefined();
    expect(await resolveProxyUrl(new URL('http://example.com'), 'system', undefined, { https_proxy: system.https_proxy })).toBeUndefined();
  });

  it('preserves system fully qualified hostnames, IDNs, wildcards and ports without changing the requested URL', async () => {
    const cases: Array<[string, string, boolean]> = [
      ['http://printer/', '<local>', true],
      ['https://PRINTER:8443/', 'other.example;<LOCAL>', true],
      ['http://printer.example/', '<local>', false],
      ['http://printer./', '<local>', false],
      ['http://192.0.2.1/', '<local>', false],
      ['http://[2001:db8::1]/', '<local>', false],
      ['http://internal.example/', 'internal.example', true],
      ['http://internal.example./', 'internal.example', true],
      ['http://internal.example/', 'internal.example.', true],
      ['http://internal.example./', 'INTERNAL.EXAMPLE.', true],
      ['http://unrelated.example./', 'internal.example', false],
      ['http://notinternal.example./', '.internal.example.', false],
      ['http://child.internal.example./', '.internal.example.', true],
      ['http://child.internal.example./', '*.internal.example.', true],
      ['http://internal.example./', '*.internal.example.', false],
      ['http://myinternal.example./', '*internal.example.', true],
      ['https://internal.example./', 'internal.example.:443', true],
      ['http://internal.example./', 'internal.example.:443', false],
      ['http://child.internal.example.:8080/', '*.internal.example.:8080', true],
      ['http://child.internal.example.:8081/', '*.internal.example.:8080', false],
      ['https://bücher.example./', 'bücher.example.', true],
       ['http://127.0.0.1/', '*.０．０．１', true],
      ['https://xn--bcher-kva.example/', 'bücher.example', true],
      ['https://bücher.example./', 'xn--bcher-kva.example.', true],
      ['https://child.bücher.example./', '*.bücher.example.', true],
      ['http://unrelated.example/', 'internal.example,*', true],
      ['http://unrelated.example:8080/', '*:443', false],
      ['http://[2001:db8::1]/', '2001:0db8:0:0:0:0:0:1', true],
      ['https://[2001:db8::1]/', '[2001:0db8::1]:443', true],
      ['http://[2001:db8::1]/', '[2001:db8::1]:443', false],
      ['http://[2001:db8::2]/', '2001:db8::1', false],
      ['http://0.0.0.127/', '127', false],
      ['http://127.0.0.1/', '0x7f000001', false],
      ['http://10.20.1.2/', '10.20.1.2/32', true],
      ['http://10.20.1.3/', '10.20.1.2/32', false],
      ['http://10.20.1.2/', '0.0.0.0/0', true],
      ['http://example.test/', '0.0.0.0/0', false],
      ['http://[2001:db8::1]/', '2001:db8::1/128', true],
      ['http://[2001:db8::2]/', '2001:db8::1/128', false],
      ['http://[2001:db8::1]/', '::/0', true],
      ['http://10.20.1.2/', '::/0', false],
      ['http://[::ffff:10.20.1.2]/', '10.20.0.0/16', true],
      ['http://10.20.1.2/', '[::ffff:10.20.0.0]/95', false],
      ['http://10.20.1.2/', '10.20.0.0./16', false],
      ['http://10.20.1.2/', '10.20.0.0/016', false],
      ['http://[::1]/', '[::1]:bad', false],
      ['http://127.0.0.2/', '*127.1', false],
      ['http://127.0.0.2/', '127.1', true],
      ['http://127.0.0.2/', '*0177.0.0.1', false],
      ['http://127.0.0.2:8080/', '*localhost:8080', true],
      ['http://127.0.0.2:8081/', '*localhost:8080', false],
      ['http://[::1]/', '*127.0.0.1', true],
      ['http://127.0.0.2/', '*.localhost', false],
      ['http://127.0.0.1/', '*.0.0.1', true],
      ['http://127.0.0.2/', '*.0.0.1', false],
      ['http://[::1]/', '*[::1]', true],
      ['http://[2001:db8::1]/', '*::1', false]
    ];
    for (const [url, no_proxy, expected] of cases) {
      const target = new URL(url);
      const before = target.href;
      const system = { http_proxy: 'http://proxy.example.com:8080', https_proxy: 'http://proxy.example.com:8080', no_proxy };
      const route = await resolveProxyRoute(target, 'system', undefined, system);
      expect(route.kind, url + ' / ' + no_proxy).toBe(expected ? 'direct' : 'proxy');
      if (route.kind === 'proxy') {
        expect(route.url.hostname).toBe('proxy.example.com');
      }
      expect(target.href).toBe(before);
    }
  });

  it('preserves system IPv4 and IPv6 CIDR exclusions without bypassing outside addresses', async () => {
    const system = { http_proxy: 'http://proxy.example.com:8080', https_proxy: 'http://proxy.example.com:8080',
      no_proxy: '10.20.0.0/16,2001:db8:abcd::/48,[::ffff:192.0.2.0]/120' };
    for (const target of ['http://10.20.1.2/', 'https://10.20.255.255/', 'http://[::ffff:10.20.1.2]/',
      'https://[2001:db8:abcd::1]/', 'http://192.0.2.5/']) {
      expect(await resolveProxyUrl(new URL(target), 'system', undefined, system)).toBeUndefined();
    }
    for (const target of ['http://10.21.1.2/', 'https://[2001:db8:abce::1]/', 'http://192.0.3.5/', 'http://example.test/']) {
      expect((await resolveProxyUrl(new URL(target), 'system', undefined, system))?.hostname).toBe('proxy.example.com');
    }
    for (const no_proxy of ['10.20.0.0/33', '10.20.0.0/-1', '10.20.0.0/16:80', '[10.20.0.0]/16', 'example.test/0', '[' + ':'.repeat(16_384) + '/64']) {
      expect((await resolveProxyUrl(new URL('http://10.20.1.2'), 'system', undefined, { ...system, no_proxy }))?.hostname)
        .toBe('proxy.example.com');
    }
  });

  it('matches mapped destinations against IPv6 ranges without matching native IPv4', async () => {
    const proxy = 'http://proxy.example.com:8080';
    for (const [target, bypass, direct] of [
      ['http://[::ffff:192.0.2.1]/', '::/0', true],
      ['http://192.0.2.1/', '::/0', false],
      ['http://[::ffff:192.0.2.1]/', '192.0.2.0/24', true],
      ['http://[::ffff:192.0.3.1]/', '192.0.2.0/24', false],
      ['http://[::ffff:192.0.2.1]/', '::ffff:192.0.0.0/80', true]
    ] as const) {
      const route = await resolveProxyRoute(new URL(target), 'system', undefined, { http_proxy: proxy, no_proxy: bypass });
      expect(route.kind).toBe(direct ? 'direct' : 'proxy');
    }
  });

  it('preserves system loopback and mapped-IP aliases and their port restrictions', async () => {
    const system = { http_proxy: 'http://proxy.example.com:8080', https_proxy: 'http://proxy.example.com:8080', no_proxy: 'localhost:8080,192.0.2.1' };
    for (const target of ['http://127.0.0.2:8080/', 'http://[::1]:8080/', 'http://0.0.0.0:8080/', 'http://[::ffff:192.0.2.1]/']) {
      expect(await resolveProxyUrl(new URL(target), 'system', undefined, system)).toBeUndefined();
    }
    for (const target of ['http://127.0.0.2:8081/', 'http://192.0.2.2/', 'http://localhost.example.test:8080/']) {
      expect((await resolveProxyUrl(new URL(target), 'system', undefined, system))?.hostname).toBe('proxy.example.com');
    }
    expect(await resolveProxyUrl(new URL('http://10.20.1.2'), 'system', undefined, { ...system, no_proxy: '0x0a.024.0.0/16' })).toBeUndefined();
  });

  it('requests IPv4 DNS resolution for a local SOCKS4 lookup', async () => {
    const sockets = new Set<net.Socket>();
    let destination: number[] | undefined;
    const proxy = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      let bytes = Buffer.alloc(0);
      let connected = false;
      socket.on('data', (chunk) => {
        bytes = Buffer.concat([bytes, chunk]);
        if (!connected) {
          const end = bytes.indexOf(0, 8);
          if (end === -1) {
            return;
          }
          destination = Array.from(bytes.subarray(4, 8));
          bytes = bytes.subarray(end + 1);
          connected = true;
          socket.write(Buffer.from([0, 90, 0, 0, 0, 0, 0, 0]));
        }
        if (connected && bytes.includes(Buffer.from('\r\n\r\n'))) {
          socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        }
      });
    });
    let agent: http.Agent | undefined;
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const target = new URL('http://dual-stack.example.test/');
      agent = createRequestAgent(target, new URL('socks4://127.0.0.1:' + (proxy.address() as AddressInfo).port), {});
      const lookup = vi.fn((_host, options, callback) => {
        if (options.family === 4) {
          callback(null, '192.0.2.10', 4);
        } else {
          callback(null, '2001:db8::1', 6);
        }
      });
      const body = await new Promise<string>((resolve, reject) => {
        const request = http.get(target, { agent, lookup }, (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          response.on('error', reject);
          response.on('end', () => resolve(Buffer.concat(chunks).toString()));
        });
        request.on('error', reject);
        request.setTimeout(2000, () => request.destroy(new Error('SOCKS4 fixture timed out')));
      });
      expect(body).toBe('ok');
      expect(lookup).toHaveBeenCalledWith(target.hostname, expect.objectContaining({ family: 4, all: false }), expect.any(Function));
      expect(destination).toEqual([192, 0, 2, 10]);
    } finally {
      agent?.destroy();
      sockets.forEach((socket) => socket.destroy());
      if (proxy.listening) {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    }
  }, 5000);

  it('accepts a system SOCKS proxy and preserves its DNS policy and authentication', async () => {
    const result = await resolveProxyUrl(new URL('https://example.com'), 'system', undefined, {
      https_proxy: 'socks5h://a%40b:x%3Ay@proxy.example.com:1080'
    });
    expect(result?.href).toBe('socks5h://a%40b:x%3Ay@proxy.example.com:1080');
  });

  it('normalizes Unicode system SOCKS hostnames without losing authentication', async () => {
    const route = await resolveProxyRoute(new URL('https://example.test'), 'system', undefined,
      { https_proxy: 'socks5h://a%40b:x%3Ay@bücher.example:1080' });
    expect(route).toEqual({ kind: 'proxy', url: new URL('socks5h://a%40b:x%3Ay@xn--bcher-kva.example:1080') });
  });

  it('normalizes Unicode SOCKS PAC hostnames', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-idna-'));
    try {
      const pacPath = join(directory, 'proxy.pac');
      await writeFile(pacPath, 'function FindProxyForURL() { return "SOCKS5 bücher.example:1080"; }');
      const route = await resolveProxyRoute(new URL('https://example.test'), 'system', undefined,
        { pac_url: pathToFileURL(pacPath).href }, {}, undefined, createRequestDeadline(8000));
      expect(route).toEqual({ kind: 'proxy', url: new URL('socks5://xn--bcher-kva.example:1080') });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('uses unbracketed IPv6 socket hosts without modifying the SOCKS proxy URL', () => {
    for (const target of ['http://example.com', 'https://example.com']) {
      for (const proxyUrl of ['socks4://[::1]:1080', 'socks5h://user:secret@[::1]:1080', 'socks5://proxy.example.com:1080', 'socks5://127.0.0.1:1080']) {
        const proxy = new URL(proxyUrl);
        const agent = createRequestAgent(new URL(target), proxy, {}) as SocksProxyAgent;
        try {
          expect(agent).toBeInstanceOf(SocksProxyAgent);
          expect(agent.proxy.host).toBe(proxy.hostname === '[::1]' ? '::1' : proxy.hostname);
          expect(agent.proxy.port).toBe(1080);
          expect(proxy.href).toBe(proxyUrl);
          expect(agent.protocol).toBe(new URL(target).protocol);
        } finally {
          agent.destroy();
        }
      }
    }
  });

  it('accepts an omitted scheme and default port', async () => {
    const result = await resolveProxyUrl(new URL('http://example.com'), 'system', undefined, { http_proxy: 'proxy.example.com' });
    expect(result?.href).toBe('http://proxy.example.com/');
  });

  it('uses shared bypass semantics for exact hosts, wildcards, ports and IPv6', async () => {
    const config = { hostname: 'proxy.example.com' };
    const resolve = (target: string, bypassProxy: string | string[]) =>
      resolveProxyUrl(new URL(target), 'on', { ...config, bypassProxy });
    expect(await resolve('https://example.com', ['example.com:443'])).toBeUndefined();
    expect(await resolve('http://example.com', 'example.com:443')).toBeDefined();
    expect(await resolve('https://a.internal.com', '*.internal.com')).toBeUndefined();
    expect(await resolve('https://notinternal.com', '*.internal.com')).toBeDefined();
    expect(await resolve('http://[::1]:8080', '[::1]:8080')).toBeUndefined();
    expect(await resolve('http://example.com', '*')).toBeUndefined();
  });

  it('uses the shared PAC resolver for each destination', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-proxy-'));
    try {
      const pacPath = join(directory, 'proxy.pac');
      await writeFile(pacPath, 'function FindProxyForURL(url, host) { return host === "direct.example.com" ? "DIRECT" : "PROXY proxy.example.com:8080"; }');
      const system = { pac_url: pathToFileURL(pacPath).href };
      expect((await resolveProxyUrl(new URL('https://example.com'), 'system', undefined, system))?.href)
        .toBe('http://proxy.example.com:8080/');
      expect(await resolveProxyRoute(new URL('http://direct.example.com'), 'system', undefined, system)).toEqual({ kind: 'direct' });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('reloads a repaired PAC after initialization failure but caches successful DIRECT', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-repair-'));
    try {
      const pacPath = join(directory, 'proxy.pac');
      const system = { pac_url: pathToFileURL(pacPath).href };
      const target = new URL('http://repair.test');
      await writeFile(pacPath, 'function FindProxyForURL( {');
      expect(await resolveProxyRoute(target, 'system', undefined, system)).toEqual({ kind: 'direct' });
      await writeFile(pacPath, 'function FindProxyForURL() { return "PROXY proxy.example.com:8080"; }');
      expect((await resolveProxyUrl(target, 'system', undefined, system))?.href).toBe('http://proxy.example.com:8080/');

      const directPath = join(directory, 'direct.pac');
      const directSystem = { pac_url: pathToFileURL(directPath).href };
      await writeFile(directPath, 'function FindProxyForURL() { return "DIRECT"; }');
      expect(await resolveProxyRoute(target, 'system', undefined, directSystem)).toEqual({ kind: 'direct' });
      await writeFile(directPath, 'function FindProxyForURL() { return "PROXY proxy.example.com:8080"; }');
      expect(await resolveProxyRoute(target, 'system', undefined, directSystem)).toEqual({ kind: 'direct' });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15000);

  it.each(['success', 'cancel', 'timeout'] as const)('keeps the PAC budget active during worker termination (%s)', async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-termination-'));
    const first = workers.length;
    const controller = new AbortController();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    let release!: () => void;
    terminationGate.started = false;
    terminationGate.wait = new Promise<void>((resolve) => { release = resolve; });
    try {
      const pacPath = join(directory, 'proxy.pac');
      await writeFile(pacPath, 'function FindProxyForURL() { return "PROXY proxy.example.com:8080"; }');
      const pending = resolveProxyRoute(new URL('http://termination.test'), 'system', undefined,
        { pac_url: pathToFileURL(pacPath).href }, {}, controller.signal, createRequestDeadline(8000));
      const result = mode === 'success'
        ? expect(pending).resolves.toMatchObject({ kind: 'proxy', url: new URL('http://proxy.example.com:8080/') })
        : expect(pending).rejects.toMatchObject({ code: mode === 'cancel' ? AxiosError.ERR_CANCELED : AxiosError.ECONNABORTED });
      await Promise.all([
        result,
        vi.waitFor(() => expect(terminationGate.started).toBe(true), { timeout: 3000 }).then(() => {
          if (mode === 'cancel') {
            controller.abort();
          } else if (mode === 'timeout') {
            clock.mockReturnValue(5001);
          }
          release();
        })
      ]);
    } finally {
      controller.abort();
      release();
      terminationGate.wait = undefined;
      clock.mockRestore();
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('propagates PAC cancellation before a delayed termination settles', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-cancel-cleanup-'));
    const first = workers.length;
    const controller = new AbortController();
    let release!: () => void;
    terminationGate.started = false;
    terminationGate.wait = new Promise<void>((resolve) => { release = resolve; });
    try {
      const file = join(directory, 'proxy.pac');
      await writeFile(file, 'function FindProxyForURL() { while (true) {} }');
      const pending = resolveProxyRoute(new URL('http://cancel-cleanup.test'), 'system', undefined,
        { pac_url: pathToFileURL(file).href }, {}, controller.signal);
      const assertion = expect(pending).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
      await vi.waitFor(() => expect(workers[first]?.online).toBe(true), { timeout: 3000 });
      controller.abort();
      await vi.waitFor(() => expect(terminationGate.started).toBe(true));
      await assertion;
    } finally {
      controller.abort();
      release();
      terminationGate.wait = undefined;
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('evicts a failed PAC before cancellation during termination', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-failed-cleanup-'));
    const first = workers.length;
    const controller = new AbortController();
    let release!: () => void;
    terminationGate.started = false;
    terminationGate.wait = new Promise<void>((resolve) => { release = resolve; });
    try {
      const file = join(directory, 'proxy.pac');
      const system = { pac_url: pathToFileURL(file).href };
      const target = new URL('http://repair-cleanup.test');
      await writeFile(file, 'function FindProxyForURL( {');
      const pending = resolveProxyRoute(target, 'system', undefined, system, {}, controller.signal);
      const assertion = expect(pending).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
      await vi.waitFor(() => expect(terminationGate.started).toBe(true), { timeout: 3000 });
      controller.abort();
      await assertion;
      release();
      terminationGate.wait = undefined;
      await writeFile(file, 'function FindProxyForURL() { return "PROXY proxy.example.com:8080"; }');
      expect((await resolveProxyUrl(target, 'system', undefined, system))?.href).toBe('http://proxy.example.com:8080/');
    } finally {
      controller.abort();
      release();
      terminationGate.wait = undefined;
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15000);

  it.each([2500, 0])('terminates a non-yielding PAC worker with request timeout %d', async (timeout) => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-timeout-'));
    const first = workers.length;
    const controller = new AbortController();
    try {
      const pacPath = join(directory, 'infinite.pac');
      await writeFile(pacPath, 'function FindProxyForURL(url, host) { while (true) {} }');
      const pending = resolveProxyRoute(new URL('https://deadline.test'), 'system', undefined,
        { pac_url: pathToFileURL(pacPath).href }, {}, controller.signal, createRequestDeadline(timeout));
      const failed = expect(pending).rejects.toMatchObject({ code: AxiosError.ECONNABORTED });
      await Promise.all([
        failed,
        vi.waitFor(() => expect(workers[first]?.online).toBe(true), { timeout: 2000 })
      ]);
      await vi.waitFor(() => expect(workers[first].exited).toBe(true));
    } finally {
      controller.abort();
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('uses explicit DIRECT when a worker exits before returning a directive', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-exit-'));
    const first = workers.length;
    const controller = new AbortController();
    try {
      const pacPath = join(directory, 'infinite.pac');
      await writeFile(pacPath, 'function FindProxyForURL(url, host) { while (true) {} }');
      const pending = resolveProxyRoute(new URL('https://early-exit.test'), 'system', undefined,
        { pac_url: pathToFileURL(pacPath).href }, {}, controller.signal);
      const result = expect(pending).resolves.toEqual({ kind: 'direct' });
      await Promise.all([
        result,
        vi.waitFor(() => expect(workers[first]?.online).toBe(true), { timeout: 2000 })
          .then(() => workers[first].worker.terminate())
      ]);
    } finally {
      controller.abort();
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('cancels one PAC evaluation without canceling another', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-cancel-'));
    const controller = new AbortController();
    const first = workers.length;
    try {
      const pacPath = join(directory, 'proxy.pac');
      await writeFile(pacPath, 'function FindProxyForURL(url, host) { if (host === "stalled.test") { while (true) {} } return "PROXY proxy.example.com:8080"; }');
      const system = { pac_url: pathToFileURL(pacPath).href };
      evaluationGate.url = 'http://other.test/';
      const gate = new Int32Array(new SharedArrayBuffer(4));
      evaluationGate.buffer = gate.buffer as SharedArrayBuffer;
      const stalled = resolveProxyUrl(new URL('http://stalled.test'), 'system', undefined, system, {}, controller.signal);
      const canceled = expect(stalled).rejects.toMatchObject({ code: AxiosError.ERR_CANCELED });
      const successful = resolveProxyUrl(new URL('http://other.test'), 'system', undefined, system, {}, undefined,
        createRequestDeadline(8000));
      const sibling = expect(successful).resolves.toMatchObject({ href: 'http://proxy.example.com:8080/' });
      await Promise.all([
        canceled,
        sibling,
        vi.waitFor(() => {
          expect(workers.slice(first).find(({ url }) => url === 'http://stalled.test/')?.online).toBe(true);
          expect(workers.slice(first).find(({ url }) => url === 'http://other.test/')?.online).toBe(true);
        }, { timeout: 2000 }).then(async () => {
          controller.abort();
          await canceled;
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
        })
      ]);
      await vi.waitFor(() => expect(workers.slice(first).find(({ url }) => url === 'http://stalled.test/')?.exited).toBe(true));
    } finally {
      evaluationGate.url = '';
      evaluationGate.buffer = undefined;
      controller.abort();
      await Promise.all(workers.slice(first).map(({ worker }) => worker.terminate()));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 12000);

  it('returns authenticated PAC directives without constructing a routing agent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-pac-auth-'));
    try {
      const pacPath = join(directory, 'proxy.pac');
      await writeFile(pacPath, 'function FindProxyForURL() { return "PROXY user:secret@proxy.example.com:8080; DIRECT"; }');
      const proxy = await resolveProxyUrl(new URL('http://example.test'), 'system', undefined,
        { pac_url: pathToFileURL(pacPath).href }, {}, undefined, createRequestDeadline(8000));
      expect(proxy?.href).toBe('http://user:secret@proxy.example.com:8080/');
      const agent = createRequestAgent(new URL('http://example.test'), proxy, {});
      try {
        expect((agent as unknown as { proxy: URL }).proxy.href).toBe('http://proxy.example.com:8080/');
      } finally {
        agent.destroy();
      }
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 10000);

  it('shares one HTTP PAC download across requests while evaluating each destination', async () => {
    let downloads = 0;
    const server = http.createServer((_req, res) => {
      downloads++;
      res.end('function FindProxyForURL(url, host) { return host === "direct.test" ? "DIRECT" : "PROXY proxy.example.com:8080"; }');
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const system = { pac_url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/proxy.pac' };
      const resolve = (url: string) => resolveProxyUrl(new URL(url), 'system', undefined, system, {}, undefined, createRequestDeadline(8000));
      const [direct, proxied] = await Promise.all([resolve('http://direct.test'), resolve('https://proxied.test')]);
      expect(direct).toBeUndefined();
      expect(proxied?.href).toBe('http://proxy.example.com:8080/');
      expect((await resolve('http://another.test'))?.href).toBe('http://proxy.example.com:8080/');
      expect(downloads).toBe(1);
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }, 12000);

  it.each(['PROXY user%zz:pw@proxy.example:8080', 'PROXY user:pw%zz@proxy.example:8080', 'PROXY proxy.example:0', 'PROXY proxy.example:8080/path', 'PROXY proxy.example:8080/config/..', 'PROXY proxy.example:8080/%2e%2e'])(
    'uses explicit DIRECT for an invalid PAC directive %s', async (directive) => {
      const directory = await mkdtemp(join(tmpdir(), 'bruno-invalid-pac-'));
      try {
        const pacPath = join(directory, 'proxy.pac');
        await writeFile(pacPath, 'function FindProxyForURL() { return ' + JSON.stringify(directive) + '; }');
        const route = await resolveProxyRoute(new URL('https://example.test'), 'system', undefined,
          { pac_url: pathToFileURL(pacPath).href }, {}, undefined, createRequestDeadline(8000));
        expect(route).toEqual({ kind: 'direct' });
      } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }, 10000
  );

  it('falls back to direct routing when an OS PAC file is unavailable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-proxy-'));
    try {
      const system = {
        pac_url: pathToFileURL(join(directory, 'missing.pac')).href,
        http_proxy: 'http://proxy.example.com:8080',
        https_proxy: 'http://proxy.example.com:8080'
      };
      for (const target of ['http://example.com', 'https://example.com']) {
        expect(await resolveProxyRoute(new URL(target), 'system', undefined, system)).toEqual({ kind: 'direct' });
      }
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('keeps HTTP proxy agent URLs free of credentials while preserving the auth hook', () => {
    const proxy = new URL('http://a%40b:x%3Ay@proxy.example.com:8080');
    for (const target of ['http://example.com', 'https://example.com']) {
      const agent = createRequestAgent(new URL(target), proxy, {});
      try {
        const routed = agent as unknown as { proxy: URL; proxyHeaders: () => Record<string, string> };
        expect(routed.proxy.href).toBe('http://proxy.example.com:8080/');
        expect(routed.proxyHeaders()).toEqual({
          'Proxy-Authorization': 'Basic ' + Buffer.from('a@b:x:y').toString('base64')
        });
        expect(proxy.username).toBe('a%40b');
      } finally {
        agent.destroy();
      }
    }
  });

  it('applies SSL verification policy to the HTTPS proxy without sharing destination client credentials', () => {
    const proxy = new URL('https://proxy.example.com');
    for (const target of ['http://example.com', 'https://example.com']) {
      const agent = createRequestAgent(new URL(target), proxy, {
        rejectUnauthorized: false, ca: 'proxy-ca', cert: 'client-cert', key: 'client-key'
      });
      try {
        const { connectOpts } = agent as unknown as { connectOpts: Record<string, unknown> };
        expect(connectOpts).toMatchObject({ rejectUnauthorized: false, ca: 'proxy-ca' });
        expect(connectOpts).not.toHaveProperty('cert');
        expect(connectOpts).not.toHaveProperty('key');
      } finally {
        agent.destroy();
      }
    }
  });

  it('rejects incomplete or malformed manual endpoints rather than routing directly', async () => {
    for (const config of [
      { hostname: ' ' }, { hostname: 'proxy.example.com:8080' }, { hostname: 'proxy.example.com/path' },
      { hostname: 'user@proxy.example.com' }, { hostname: '[::1]:80' }, { hostname: 'proxy.example.com', port: 0 },
      { hostname: 'proxy.example.com', port: 65536 }, { hostname: 'proxy.example.com', port: 1.5 },
      { hostname: 'proxy.example.com', port: '80/other' }
    ]) {
      await expect(resolveProxyUrl(new URL('http://example.com'), 'on', config)).rejects.toThrow('Invalid proxy configuration');
    }
  });

  it('sets SNI for DNS-named HTTPS proxies only, including forward and CONNECT agents', () => {
    for (const target of ['http://example.com', 'https://example.com']) {
      for (const hostname of ['proxy.example.com', '127.0.0.1', '[::1]']) {
        const agent = createRequestAgent(new URL(target), new URL('https://' + hostname), {});
        try {
          const { connectOpts } = agent as unknown as { connectOpts: Record<string, unknown> };
          expect(connectOpts.servername).toBe(hostname === 'proxy.example.com' ? hostname : undefined);
        } finally {
          agent.destroy();
        }
      }
    }
  });

  it.each(['http://proxy.example:8080/proxy.pac', 'http://proxy.example:8080/?q=1', 'http://proxy.example:8080/#fragment', 'http://proxy.example:8080/config/..', 'proxy.example:8080/%2e%2e'])(
    'rejects non-authority system proxy endpoint %s', async (endpoint) => {
      await expect(resolveProxyRoute(new URL('https://example.test'), 'system', undefined, {
        https_proxy: endpoint
      })).rejects.toMatchObject({ message: 'Invalid proxy configuration' });
    }
  );

  it('does not reinterpret a long internal run of dots as a valid bypass suffix', async () => {
    const system = { https_proxy: 'http://proxy.example:8080', no_proxy: '*localhost' + '.'.repeat(32_768) + 'invalid' };
    const route = await resolveProxyRoute(new URL('https://localhost'), 'system', undefined, system);
    expect(route.kind).toBe('proxy');
  });

  it('rejects malformed proxies without including credentials in the error', async () => {
    await expect(resolveProxyUrl(new URL('https://example.com'), 'system', undefined, {
      https_proxy: 'ftp://user:secret@proxy'
    })).rejects.toMatchObject({ message: 'Invalid proxy configuration' });
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on', {
      protocol: 'socks5', hostname: 'proxy.example.com', port: -1
    })).rejects.toMatchObject({ message: 'Invalid proxy configuration' });
  });
});
