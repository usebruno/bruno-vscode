import { isIP } from 'node:net';
import { getPublicSuffix } from 'tough-cookie';
import type { Cookie } from 'tough-cookie';
import type { CookieFields, CookieId, UrlCookies } from '@bruno-types';

import { cookiesStore } from '../store/cookies';
import {
  addCookieForDomain,
  deleteCookie,
  deleteCookiesForDomain,
  getDomainsWithCookies,
  modifyCookieForDomain
} from './cookies';

export type { CookieFields, CookieId };

// Control characters and `;` would change the meaning of the Cookie header
const UNSAFE_VALUE = /[\x00-\x1f\x7f;]/;
const UNSAFE_NAME = /[\x00-\x1f\x7f;=]/;

/** The host name of what was typed: a domain, `host:port` or a whole URL. */
const toHostname = (domain: string): string => {
  const input = domain.trim().replace(/^\./, '');

  // An IPv6 address as the jar stores it, without brackets
  if (isIP(input)) {
    return input;
  }

  try {
    const { hostname } = new URL(input.includes('://') ? input : `http://${input}`);

    return hostname.replace(/^\[|\]$/g, '');
  } catch {
    throw new Error('Enter a valid domain');
  }
};

const allowsSubdomains = (hostname: string): boolean => {
  if (isIP(hostname)) {
    return false;
  }

  try {
    // Null for a public suffix such as `co.uk`, throws for names such as `localhost`
    return Boolean(getPublicSuffix(hostname));
  } catch {
    return false;
  }
};

/** Checks a cookie received from a webview. Error messages never include its value. */
const validateCookie = (input: unknown): CookieFields => {
  if (typeof input !== 'object' || input === null) {
    throw new Error('Invalid cookie');
  }

  const { key, value, domain, path, expires, secure, httpOnly, hostOnly, sameSite } = input as Record<string, unknown>;

  if (typeof key !== 'string' || !key.trim() || UNSAFE_NAME.test(key)) {
    throw new Error('Enter a name without ";", "=" or control characters');
  }

  if (typeof value !== 'string' || UNSAFE_VALUE.test(value)) {
    throw new Error('Enter a value without ";" or control characters');
  }

  if (typeof domain !== 'string' || !domain.trim()) {
    throw new Error('Enter a domain');
  }

  if (typeof path !== 'string' || !path.startsWith('/') || UNSAFE_VALUE.test(path)) {
    throw new Error('Enter a path that starts with "/"');
  }

  if (typeof secure !== 'boolean' || typeof httpOnly !== 'boolean' || typeof hostOnly !== 'boolean') {
    throw new Error('Invalid cookie flags');
  }

  if (expires !== null && (typeof expires !== 'string' || !(Date.parse(expires) > Date.now()))) {
    throw new Error('Enter an expiration date in the future');
  }

  if (sameSite !== undefined && sameSite !== 'strict' && sameSite !== 'lax' && sameSite !== 'none') {
    throw new Error('SameSite must be Strict, Lax or None');
  }

  const name = key.trim();
  const hostname = toHostname(domain);

  if (!hostOnly && !allowsSubdomains(hostname)) {
    throw new Error(`Cookies for ${hostname} cannot include subdomains`);
  }

  if (sameSite === 'none' && !secure) {
    throw new Error('SameSite None requires Secure');
  }

  if (name.startsWith('__Secure-') && !secure) {
    throw new Error('A __Secure- cookie requires Secure');
  }

  if (name.startsWith('__Host-') && !(secure && hostOnly && path === '/')) {
    throw new Error('A __Host- cookie requires Secure, path "/" and no subdomains');
  }

  return {
    key: name,
    value,
    domain: hostname,
    path,
    expires,
    secure,
    httpOnly,
    hostOnly,
    ...(sameSite && { sameSite })
  };
};

export const listCookies = (): Promise<Array<{ domain: string; cookies: Cookie[] }>> => {
  return getDomainsWithCookies();
};

/** The deadline as a date, whether the cookie was set with Expires or with Max-Age. */
const toExpiry = (cookie: Cookie): string | null => {
  const time = cookie.expiryTime();

  // Infinity means no deadline, and a date cannot hold more than 8.64e15
  return time !== undefined && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : null;
};

const toFields = (cookie: Cookie): CookieFields => {
  const { key, value, domain, path, secure, httpOnly, sameSite } = cookie;
  const { hostOnly } = cookie as Cookie & { hostOnly?: boolean };

  return {
    key,
    value,
    domain: domain as string,
    path: path ?? '/',
    expires: toExpiry(cookie),
    secure: Boolean(secure),
    httpOnly: Boolean(httpOnly),
    hostOnly: Boolean(hostOnly),
    ...((sameSite === 'strict' || sameSite === 'lax' || sameSite === 'none') && { sameSite })
  };
};

/** The cookies a host can receive, on any path and whether or not they require HTTPS. */
export const listCookiesForUrl = async (url: string): Promise<UrlCookies> => {
  const host = toHostname(url);
  const domains = await listCookies();
  const cookies = domains
    .flatMap((entry) => entry.cookies)
    .map(toFields)
    .filter(({ domain, hostOnly }) => domain === host || (!hostOnly && host.endsWith(`.${domain}`)))
    .sort((a, b) => a.key.localeCompare(b.key) || a.path.localeCompare(b.path));

  return { host, cookies };
};

const findCookie = async ({ domain, path, key }: CookieId): Promise<Cookie | undefined> => {
  const domains = await listCookies();

  return domains
    .flatMap(({ cookies }) => cookies)
    .find((cookie) => cookie.domain === domain && cookie.path === path && cookie.key === key);
};

const persist = async (): Promise<void> => {
  try {
    await cookiesStore.persist();
  } catch {
    // Tries again later
    cookiesStore.saveCookieJar();
    throw new Error('The change applies now, but it could not be saved and may be undone on restart');
  }
};

export const getCookieHost = (url: string): string => toHostname(url);

const EDITABLE_FIELDS = ['value', 'expires', 'secure', 'httpOnly', 'hostOnly', 'sameSite'] as const;

/** Whether the stored cookie still is what the user saw. */
const isUnchanged = (stored: Cookie, seen: CookieFields): boolean => {
  const current = toFields(stored);

  return EDITABLE_FIELDS.every((field) => current[field] === seen[field]);
};

export const addCookie = async (input: unknown): Promise<void> => {
  const cookie = validateCookie(input);

  if (await findCookie(cookie)) {
    throw new Error(`A cookie named "${cookie.key}" already exists for this domain and path`);
  }

  await addCookieForDomain(cookie.domain, cookie);
  await persist();
};

/** Changes a cookie's name, value and attributes. Its domain and path stay as they are.
 *
 * `original` is the cookie as the user saw it when editing began.
 */
export const updateCookie = async (original: CookieFields, input: unknown): Promise<void> => {
  const id: CookieId = original;
  const existing = await findCookie(id);

  if (!existing) {
    throw new Error('This cookie no longer exists');
  }

  // A response or a script may have replaced it since
  if (!isUnchanged(existing, original)) {
    throw new Error('This cookie changed while you were editing. Cancel and edit it again');
  }

  const cookie = validateCookie({ ...(input as object), domain: id.domain, path: id.path });

  if (cookie.key === id.key) {
    await modifyCookieForDomain(cookie.domain, existing, cookie);
  } else {
    if (await findCookie(cookie)) {
      throw new Error(`A cookie named "${cookie.key}" already exists for this domain and path`);
    }

    // The jar identifies a cookie by name, so renaming is adding one and removing the other
    await addCookieForDomain(cookie.domain, { ...cookie, creation: existing.creation as Date });
    try {
      await deleteCookie(id.domain, id.path, id.key);
    } catch (err) {
      await deleteCookie(cookie.domain, cookie.path, cookie.key);
      throw err;
    }
  }

  await persist();
};

/** `original` is the cookie as it was listed. */
export const removeCookie = async (original: CookieFields): Promise<void> => {
  const existing = await findCookie(original);

  if (existing && !isUnchanged(existing, original)) {
    throw new Error('This cookie changed since it was listed. Check it and delete it again');
  }

  await deleteCookie(original.domain, original.path, original.key);
  await persist();
};

export const clearDomainCookies = async (domain: string): Promise<void> => {
  await deleteCookiesForDomain(domain);
  await persist();
};
