import type { CookieFields, CookieId } from '@bruno-types';

import { addCookie, getCookieHost, listCookiesForUrl, removeCookie, updateCookie } from '../utils/cookie-operations';
import { registerRestrictedHandler } from './handlers';

const toCookieId = (input: unknown): CookieId => {
  const { domain, path, key } = (input ?? {}) as Record<string, unknown>;

  if (typeof domain !== 'string' || typeof path !== 'string' || typeof key !== 'string') {
    throw new Error('Invalid cookie');
  }

  return { domain, path, key };
};

/** The id plus what the user saw, compared with the stored cookie before changing it. */
const toSnapshot = (input: unknown): CookieFields => ({ ...(input as CookieFields), ...toCookieId(input) });

const toUrl = (input: unknown): string => {
  if (typeof input !== 'string') {
    throw new Error('Invalid URL');
  }

  return input;
};

export const registerCookieHandlers = (): void => {
  registerRestrictedHandler('renderer:list-cookies-for-url', async ([url]) => listCookiesForUrl(toUrl(url)));

  // For the add form, which needs the host but no cookie values
  registerRestrictedHandler('renderer:get-cookie-host', async ([url]) => getCookieHost(toUrl(url)));

  registerRestrictedHandler('renderer:add-cookie', async ([cookie]) => addCookie(cookie));

  registerRestrictedHandler('renderer:update-cookie', async ([original, cookie]) => updateCookie(toSnapshot(original), cookie));

  registerRestrictedHandler('renderer:delete-cookie', async ([original]) => removeCookie(toSnapshot(original)));
};
