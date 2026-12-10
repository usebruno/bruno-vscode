import net from 'net';
import { domainToASCII } from 'url';

interface Address {
  address: string;
  family: number;
  mapped: boolean;
  ipv6?: string;
}

const normalizeAddress = (value: string): Address | undefined => {
  let raw = value;
  if (raw.includes('[') || raw.includes(']')) {
    if (!raw.startsWith('[') || !raw.endsWith(']') || !raw.includes(':')) {
      return undefined;
    }
    raw = raw.slice(1, -1);
  }
  // Preserve IPv4 shorthand and octal/hex notation accepted by the Axios path.
  if (!raw.includes(':') && !net.isIP(raw) && /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){1,3}$/i.test(raw)) {
    try {
      raw = new URL('http://' + raw).hostname;
    } catch {
      return undefined;
    }
  }
  const family = net.isIP(raw);
  if (family === 4) {
    return { address: raw, family, mapped: false };
  }
  if (family !== 6 || raw.includes('%')) {
    return undefined;
  }
  const address = new URL('http://[' + raw + ']').hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);

    return { address: [high >> 8, high & 255, low >> 8, low & 255].join('.'), family: 4, mapped: true, ipv6: address };
  }

  return { address, family, mapped: false };
};

const trimTrailingDots = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '.') {
    end--;
  }

  return value.slice(0, end);
};

const normalizeDomain = (value: string): string => {
  const host = trimTrailingDots(value.toLowerCase());
  if (!host || /[\s/:@?#\\%\[\]*]/.test(host)) {
    return '';
  }

  // Only IDNs need ASCII conversion. Applying it to ASCII numeric strings
  // would reinterpret invalid/single-component exclusions as IPv4 addresses.
  if (!/[^\x00-\x7f]/.test(host)) {
    return host;
  }
  // A nonnumeric terminal label prevents WHATWG IPv4 canonicalization of
  // numeric IDN suffixes (for example fullwidth digits and dot separators).
  const suffix = '.invalid';
  const ascii = domainToASCII(host + suffix);

  return ascii.endsWith(suffix) ? trimTrailingDots(ascii.slice(0, -suffix.length)) : '';
};

const normalizeHost = (value: string): string => {
  const host = trimTrailingDots(value.toLowerCase());
  const ip = normalizeAddress(host);

  return ip ? ip.address : normalizeDomain(host);
};

const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '0.0.0.0' || host === '::' || host === '::1'
    || (net.isIPv4(host) && host.startsWith('127.'));

const matchesCidr = (host: string, entry: string): boolean => {
  const match = /^([^/]+)\/(0|[1-9]\d{0,2})$/.exec(entry);
  if (!match) {
    return false;
  }
  const network = normalizeAddress(match[1]);
  const address = normalizeAddress(host);
  if (!network || !address) {
    return false;
  }
  const bits = Number(match[2]);
  // Preserve mapped IPv4 subnets (/96 and longer) for native IPv4 aliases.
  // For all other IPv6 ranges, use the original IPv6 literal, not its IPv4 alias.
  const ipv6 = network.family === 6 || (network.mapped && bits < 96);
  const prefix = bits - (!ipv6 && network.mapped ? 96 : 0);
  const candidate = ipv6 ? address.ipv6 || (address.family === 6 ? address.address : undefined)
    : address.family === 4 ? address.address : undefined;
  if (!candidate || prefix < 0 || prefix > (ipv6 ? 128 : 32)) {
    return false;
  }
  const family = ipv6 ? 'ipv6' : 'ipv4';
  const subnet = new net.BlockList();
  subnet.addSubnet(ipv6 ? network.ipv6 || network.address : network.address, prefix, family);

  return subnet.check(candidate, family);
};

const splitHostPort = (entry: string): { host: string; port: number } | undefined => {
  if (entry.startsWith('[') || entry.startsWith('*[')) {
    const match = /^(\*?\[[^\[\]]+\])(?::(\d+))?$/.exec(entry);
    if (!match || !net.isIPv6(match[1].replace(/^\*/, '').slice(1, -1))) {
      return undefined;
    }

    return { host: match[1], port: Number(match[2] || 0) };
  }
  if (entry.includes('[') || entry.includes(']')) {
    return undefined;
  }
  // A bare IPv6 address has no port; only bracketed IPv6 can specify one.
  const match = /^([^:]+):(\d+)$/.exec(entry);

  return match ? { host: match[1], port: Number(match[2]) } : { host: entry, port: 0 };
};

/**
 * Preserve the system route's Axios/proxy-from-env exclusions in addition to
 * OS exclusions returned by Bruno's shared discovery. Evaluate the snapshot
 * passed to this request, never mutate process.env or perform DNS lookups.
 * Manual proxy matching and PAC evaluation remain in the shared package.
 */
export const matchesSystemBypass = (target: URL, bypass?: string | null, windowsBypass = false): boolean => {
  const host = normalizeHost(target.hostname);
  if (!host) {
    return false;
  }
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);

  return (bypass || '').split(/[,;\s]+/).some((entry) => {
    if (!entry) {
      return false;
    }
    if (entry === '*') {
      return true;
    }
    // Windows/OS simple-hostname exclusion: do not bypass IP literals or FQDNs.
    if (entry.toLowerCase() === '<local>') {
      return !net.isIP(host) && !target.hostname.includes('.');
    }
    // Invalid CIDR entries must not fall through to hostname matching.
    if (entry.includes('/')) {
      return matchesCidr(target.hostname, entry);
    }
    const parsed = splitHostPort(entry);
    if (!parsed || (parsed.port && parsed.port !== port)) {
      return false;
    }
    if (parsed.host === '*') {
      return true;
    }
    // WinINet permits embedded/trailing wildcard patterns. Keep this separate
    // from the environment grammar and avoid backtracking regular expressions.
    if (windowsBypass && parsed.host.includes('*') && net.isIP(host) !== 6 && /^[a-z0-9_.*-]+$/i.test(parsed.host)) {
      const parts = parsed.host.toLowerCase().split('*');
      const first = parts.shift()!;
      const last = parts.pop() ?? '';
      if (!host.startsWith(first) || !host.endsWith(last) || first.length + last.length > host.length) {
        return false;
      }
      let cursor = first.length;
      const limit = host.length - last.length;
      for (const part of parts) {
        const found = host.indexOf(part, cursor);
        if (found < 0 || found + part.length > limit) {
          return false;
        }
        cursor = found + part.length;
      }
      return true;
    }
    const suffix = parsed.host.startsWith('*') || parsed.host.startsWith('.');
    const pattern = parsed.host.startsWith('*') ? parsed.host.slice(1) : parsed.host;
    const dotted = pattern.startsWith('.');
    if (suffix) {
      // Preserve Axios loopback alias matching for wildcard loopback names
      // without broadening dotted suffix rules or shorthand numeric patterns.
      const literal = trimTrailingDots(pattern.toLowerCase());
      const loopbackPattern = literal.includes(':') ? normalizeAddress(literal)?.address : literal;
      if (!dotted && isLoopback(host) && loopbackPattern && isLoopback(loopbackPattern)) {
        return true;
      }
      // A suffix is a text pattern, not an IP address: e.g. *.0.0.1
      // must not be rewritten as the shorthand address 0.0.0.1.
      // Keep literal IPv6 patterns exact instead of widening them into
      // suffix rules on a normalized, unbracketed address.
      if (!dotted && pattern.includes(':')) {
        const address = normalizeAddress(pattern);

        return Boolean(address && host === address.address);
      }
      const domain = normalizeDomain(dotted ? pattern.slice(1) : pattern);

      return Boolean(domain && host.endsWith((dotted ? '.' : '') + domain));
    }
    const normalized = normalizeHost(pattern);

    return Boolean(normalized && (host === normalized || (isLoopback(host) && isLoopback(normalized))));
  });
};
