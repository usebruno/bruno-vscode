import { describe, expect, it } from 'vitest';
import { buildProxyUrl, resolveProxyUrl, shouldBypassProxy } from './proxy-utils';

describe('proxy routing', () => {
  it('does not invent a proxy endpoint or port', () => {
    expect(buildProxyUrl({})).toBeUndefined();
    expect(buildProxyUrl({ hostname: 'proxy.example.com' })).toBe('http://proxy.example.com');
    expect(resolveProxyUrl(new URL('https://example.com'), 'on', {})).toBeUndefined();
  });

  it('encodes credentials and respects disabled auth', () => {
    expect(buildProxyUrl({ hostname: 'proxy.example.com', port: 8080, auth: { username: 'a@b', password: 'x:y' } }))
      .toBe('http://a%40b:x%3Ay@proxy.example.com:8080');
    expect(buildProxyUrl({ hostname: '::1', auth: { disabled: true, username: 'user', password: 'secret' } }))
      .toBe('http://[::1]');
  });

  it('uses the target protocol on each hop and honours bypass rules', () => {
    const env = { http_proxy: 'http://plain:8080', https_proxy: 'http://secure:8081', no_proxy: 'localhost,.internal.example.com' };
    expect(resolveProxyUrl(new URL('http://example.com'), 'system', undefined, env)?.hostname).toBe('plain');
    expect(resolveProxyUrl(new URL('https://example.com'), 'system', undefined, env)?.hostname).toBe('secure');
    expect(resolveProxyUrl(new URL('https://api.internal.example.com'), 'system', undefined, env)).toBeUndefined();
    expect(resolveProxyUrl(new URL('https://example.com'), 'off', undefined, env)).toBeUndefined();
  });

  it('accepts an omitted scheme and default port without constructing :undefined', () => {
    const result = resolveProxyUrl(new URL('http://example.com'), 'system', undefined, { http_proxy: 'proxy.example.com' });
    expect(result?.href).toBe('http://proxy.example.com/');
  });

  it('matches exact hosts, wildcards, port-specific rules and IPv6', () => {
    expect(shouldBypassProxy(new URL('https://example.com'), ['example.com:443'])).toBe(true);
    expect(shouldBypassProxy(new URL('http://example.com'), 'example.com:443')).toBe(false);
    expect(shouldBypassProxy(new URL('https://a.internal.com'), '*.internal.com')).toBe(true);
    expect(shouldBypassProxy(new URL('https://notinternal.com'), '*.internal.com')).toBe(false);
    expect(shouldBypassProxy(new URL('http://[::1]:8080'), '[::1]:8080')).toBe(true);
    expect(shouldBypassProxy(new URL('http://example.com'), '*')).toBe(true);
  });

  it('rejects malformed proxies without including credentials in the error', () => {
    expect(() => resolveProxyUrl(new URL('https://example.com'), 'system', undefined, { https_proxy: 'ftp://user:secret@proxy' }))
      .toThrow('Invalid proxy configuration');
  });
});
