import { isIP } from 'net';
import type { SystemProxyEnvVariables } from '@bruno-types/app/preferences';
import { isValidSystemEndpoint, type SystemProxyConfig } from './network/proxy-utils';

/** Display only protocol and endpoint, never credentials or URL parameters. */
const displayEndpoint = (value?: string | null): string | undefined => {
  if (!value?.trim()) {
    return undefined;
  }
  const input = value.trim();
  if (!isValidSystemEndpoint(input)) {
    // Do not disclose the raw setting, which may contain credentials.
    return 'Invalid proxy configuration';
  }
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : 'http://' + input);

  return url.protocol + '//' + url.host;
};

const displayBypass = ({ no_proxy, windowsBypass, kdeBypass }: SystemProxyConfig): string | undefined => {
  // Windows and KDE can qualify hosts with a scheme. Accept that syntax
  // only on native lists and never disclose userinfo, paths or queries.
  const unsafe = no_proxy?.split(/[,;\s]+/).some((entry) => {
    if ((windowsBypass || (kdeBypass && !entry.includes('*'))) &&
        /^https?:\/\/(?:[a-z0-9_.*-]+|\[[0-9a-f:.]+\])(?::\d+)?$/i.test(entry)) {
      return false;
    }

    if (/[@?#%\\=]/.test(entry)) {
      return true;
    }
    if (!entry.includes('/')) {
      return false;
    }
    const cidr = /^([^/]+)\/(0|[1-9]\d{0,2})$/.exec(entry);
    if (!cidr) {
      return true;
    }
    const address = cidr[1].startsWith('[') && cidr[1].endsWith(']') ? cidr[1].slice(1, -1) : cidr[1];
    const family = isIP(address);

    return !family || Number(cidr[2]) > (family === 4 ? 32 : 128);
  });

  return unsafe ? undefined : no_proxy ?? undefined;
};

export const toSystemProxyDisplay = (config: SystemProxyConfig): SystemProxyEnvVariables => {
  const bypass = displayBypass(config);
  const entries = config.windowsBypass === 'wininet' ? bypass?.split(/[,;\s]+/) : undefined;
  const exclusions = entries?.filter((entry) => entry.toLowerCase() !== '<-loopback>');
  const override = config.windowsBypass === 'wininet' &&
    Boolean(config.no_proxy?.split(/[,;\s]+/).some((entry) => entry.toLowerCase() === '<-loopback>'));

  return {
    http_proxy: displayEndpoint(config.http_proxy),
    https_proxy: displayEndpoint(config.https_proxy),
    no_proxy: override ? exclusions?.join(',') || undefined : bypass,
    ...(override && { implicitLoopbackBypassDisabled: true }),
    pacConfigured: Boolean(config.pac_url?.trim()),
    ...(config.autoDetect && { autoDetect: true }),
    ...(config.kdeBypass === 'only' && { reversedBypass: true }),
    // Environment-only results are ambiguous, not confirmed lookup failures.
    ...(config.discoveryError && { discoveryError: true })
  };
};
