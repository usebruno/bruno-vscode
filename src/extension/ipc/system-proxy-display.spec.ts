import { describe, expect, it } from 'vitest';
import { toSystemProxyDisplay } from './system-proxy-display';

describe('system proxy display payload', () => {
  it('displays only valid CIDR exclusions rather than paths', () => {
    const valid = '10.0.0.0/8,2001:db8::/32,[::1]/128';
    expect(toSystemProxyDisplay({ no_proxy: valid }).no_proxy).toBe(valid);
    for (const unsafe of ['proxy.test/123', '192.0.2.1/33', '::1/129', '10.0.0.0/8/1']) {
      expect(toSystemProxyDisplay({ no_proxy: unsafe }).no_proxy).toBeUndefined();
    }
  });
  it.each(['only', 'exclude'] as const)('shows safe KDE URL entries in %s mode', (kdeBypass) => {
    const no_proxy = 'https://url.test,internal.test,http://[::1]:8080';
    expect(toSystemProxyDisplay({ kdeBypass, no_proxy }).no_proxy).toBe(no_proxy);
    for (const entry of ['user:password@host', 'host/123', 'host?key', 'host#part', 'user%40host']) {
      expect(toSystemProxyDisplay({ kdeBypass, no_proxy: no_proxy + ',https://' + entry }).no_proxy).toBeUndefined();
    }
  });

  it('separates the WinINet loopback override from actual exclusions', () => {
    expect(toSystemProxyDisplay({ windowsBypass: 'wininet', no_proxy: 'printer*,<-Loopback>,<local>' }))
      .toMatchObject({ no_proxy: 'printer*,<local>', implicitLoopbackBypassDisabled: true });
    expect(toSystemProxyDisplay({ windowsBypass: 'wininet', no_proxy: '<-loopback>' }).no_proxy).toBeUndefined();
    expect(toSystemProxyDisplay({ no_proxy: '<-loopback>' })).not.toHaveProperty('implicitLoopbackBypassDisabled');
  });

  it('reports automatic discovery separately from a configured PAC URL', () => {
    expect(toSystemProxyDisplay({ autoDetect: true })).toMatchObject({ autoDetect: true, pacConfigured: false });
  });

  it.each(['wininet', 'winhttp'] as const)('shows only safe scheme-qualified patterns from %s', (windowsBypass) => {
    const no_proxy = 'https://printer*,localhost,http://[::1]:8080';
    expect(toSystemProxyDisplay({ windowsBypass, no_proxy }).no_proxy).toBe(no_proxy);
    expect(toSystemProxyDisplay({ no_proxy }).no_proxy).toBeUndefined();
    for (const unsafe of ['user:secret@host', 'host/123', 'host?key', 'host#part', 'user%40host']) {
      expect(toSystemProxyDisplay({ windowsBypass, no_proxy: no_proxy + ',https://' + unsafe }).no_proxy).toBeUndefined();
    }
  });

  it('keeps proxy-only lists distinct from bypass lists without disclosing unsafe entries', () => {
    expect(toSystemProxyDisplay({ no_proxy: 'internal.test', kdeBypass: 'only' }))
      .toMatchObject({ no_proxy: 'internal.test', reversedBypass: true });
    expect(toSystemProxyDisplay({ no_proxy: 'user:secret@host', kdeBypass: 'only' }).no_proxy).toBeUndefined();
  });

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

  it('withholds unsafe bypass strings from the renderer without changing the routing snapshot', () => {
    for (const raw of ['internal,user:secret@host', 'host?token=abc', 'host#private', 'http://host/path', 'host%40private']) {
      const config = { no_proxy: raw };
      expect(toSystemProxyDisplay(config).no_proxy).toBeUndefined();
      expect(config.no_proxy).toBe(raw);
    }
    const rules = 'localhost,.internal,10.0.0.0/8,[::1]:8443,<local>';
    expect(toSystemProxyDisplay({ no_proxy: rules }).no_proxy).toBe(rules);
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

  it('distinguishes an ambiguous environment fallback from an actual lookup error', () => {
    expect(toSystemProxyDisplay({ source: 'environment', http_proxy: 'http://proxy.example:8080' }))
      .toMatchObject({ http_proxy: 'http://proxy.example:8080' });
    expect(toSystemProxyDisplay({ source: 'environment' }).discoveryError).toBeUndefined();
    expect(toSystemProxyDisplay({ source: 'environment', discoveryError: true, http_proxy: 'http://proxy.example:8080' }))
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
