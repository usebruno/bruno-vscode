// An omitted manual host uses the legacy localhost endpoint. Whitespace alone
// and URL components are invalid in a field that accepts only a hostname.
export const parseProxyHostname = (value?: string): string | undefined => {
  if (value == null || value === '') {
    return 'localhost';
  }
  const host = typeof value === 'string' && value.trim();
  if (!host || host.length > 1024 || /[\s/@?#\\%]/.test(host) || (host.startsWith('[') && !host.endsWith(']'))) {
    return undefined;
  }
  try {
    const authority = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;

    return new URL('http://' + authority).hostname || undefined;
  } catch {
    return undefined;
  }
};

export const isValidProxyHostname = (value?: string): boolean => parseProxyHostname(value) !== undefined;
