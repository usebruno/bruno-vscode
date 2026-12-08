import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { createRequestAgent, resolveProxyUrl } from './proxy-utils';

describe('proxy routing using the shared requests package', () => {
  it('does not invent a proxy endpoint or port', async () => {
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on', {})).rejects.toThrow('Invalid proxy configuration');
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on')).rejects.toThrow('Invalid proxy configuration');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: 'proxy.example.com' }))?.href)
      .toBe('http://proxy.example.com/');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: 'proxy.example.com', port: '' }))?.href)
      .toBe('http://proxy.example.com/');
    expect((await resolveProxyUrl(new URL('https://example.com'), 'on', { hostname: 'proxy.example.com', port: '8080' }))?.href)
      .toBe('http://proxy.example.com:8080/');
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

  it('accepts a system SOCKS proxy and preserves its DNS policy and authentication', async () => {
    const result = await resolveProxyUrl(new URL('https://example.com'), 'system', undefined, {
      https_proxy: 'socks5h://a%40b:x%3Ay@proxy.example.com:1080'
    });
    expect(result?.href).toBe('socks5h://a%40b:x%3Ay@proxy.example.com:1080');
  });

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
      expect(await resolveProxyUrl(new URL('http://direct.example.com'), 'system', undefined, system)).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('falls back to direct routing when an OS PAC file is unavailable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bruno-proxy-'));
    try {
      const system = {
        pac_url: pathToFileURL(join(directory, 'missing.pac')).href,
        http_proxy: 'http://proxy.example.com:8080',
        https_proxy: 'http://proxy.example.com:8080'
      };
      for (const target of ['http://example.com', 'https://example.com']) {
        expect(await resolveProxyUrl(new URL(target), 'system', undefined, system)).toBeUndefined();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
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

  it('rejects malformed proxies without including credentials in the error', async () => {
    await expect(resolveProxyUrl(new URL('https://example.com'), 'system', undefined, {
      https_proxy: 'ftp://user:secret@proxy'
    })).rejects.toThrow('Invalid proxy configuration');
    await expect(resolveProxyUrl(new URL('https://example.com'), 'on', {
      protocol: 'socks5', hostname: 'proxy.example.com', port: -1
    })).rejects.toThrow('Invalid proxy configuration');
  });
});
