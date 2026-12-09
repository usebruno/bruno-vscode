import type { SystemProxyEnvVariables } from '@bruno-types/app/preferences';
import type { SystemProxyConfig } from './network/proxy-utils';

/** Display only protocol and endpoint, never credentials or URL parameters. */
const displayEndpoint = (value?: string | null): string | undefined => {
  if (!value?.trim()) {
    return undefined;
  }
  try {
    const input = value.trim();
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : 'http://' + input);
    if (!['http:', 'https:', 'socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'].includes(url.protocol) || !url.hostname) {
      return undefined;
    }

    return url.protocol + '//' + url.host;
  } catch {
    // Never fall back to displaying the raw value: it could contain credentials.
    return undefined;
  }
};

export const toSystemProxyDisplay = (config: SystemProxyConfig): SystemProxyEnvVariables => ({
  http_proxy: displayEndpoint(config.http_proxy),
  https_proxy: displayEndpoint(config.https_proxy),
  no_proxy: config.no_proxy ?? undefined,
  pacConfigured: Boolean(config.pac_url?.trim())
});
