import { describe, expect, it } from 'vitest';
import { toSystemProxyDisplay } from './system-proxy-display';

describe('system proxy display payload', () => {
  it('reports invalid path, query and fragment without disclosing credentials or changing routing config', () => {
    const raw = 'http://user%40mail:secret@proxy.example:8080/path?token=abc#private';
    const config = { http_proxy: raw, https_proxy: raw, no_proxy: 'localhost,.internal' };
    expect(toSystemProxyDisplay(config)).toEqual({
      http_proxy: 'Invalid proxy configuration', https_proxy: 'Invalid proxy configuration',
      no_proxy: 'localhost,.internal', pacConfigured: false
    });
    expect(config.http_proxy).toBe(raw);
    expect(config.https_proxy).toBe(raw);
  });

  it('handles IPv6, SOCKS and endpoints with no scheme', () => {
    expect(toSystemProxyDisplay({
      http_proxy: 'socks5h://user:pass@[::1]:1080', https_proxy: 'user:pass@proxy.example:8443'
    })).toMatchObject({
      http_proxy: 'socks5h://[::1]:1080', https_proxy: 'http://proxy.example:8443'
    });
  });

  it('does not disclose invalid URLs or PAC locations', () => {
    const config = { http_proxy: 'http://secret@', https_proxy: 'file:///private',
      pac_url: 'https://user:secret@pac.example/private?token=abc' };
    expect(toSystemProxyDisplay(config)).toEqual({
      http_proxy: 'Invalid proxy configuration', https_proxy: 'Invalid proxy configuration', no_proxy: undefined, pacConfigured: true
    });
  });

  it('reports an unconfirmed OS lookup while preserving environment endpoints', () => {
    expect(toSystemProxyDisplay({ source: 'environment', http_proxy: 'http://proxy.example:8080' }))
      .toMatchObject({ discoveryError: true, http_proxy: 'http://proxy.example:8080' });
    expect(toSystemProxyDisplay({ source: 'system' }).discoveryError).toBeUndefined();
  });

  it('reports PAC-only configuration without exposing its URL', () => {
    expect(toSystemProxyDisplay({ pac_url: 'file:///private/proxy.pac' })).toEqual({
      http_proxy: undefined, https_proxy: undefined, no_proxy: undefined, pacConfigured: true
    });
    expect(toSystemProxyDisplay({ pac_url: ' ' }).pacConfigured).toBe(false);
  });
});
