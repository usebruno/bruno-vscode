import type { CookieFields, CookieId } from '@bruno-types';

import { addCookie, getCookieHost, listCookiesForUrl, removeCookie, updateCookie } from '../utils/cookie-operations';
import { registerHandler } from './handlers';

const toCookieId = (input: unknown): CookieId => {
  const { domain, path, key } = (input ?? {}) as Record<string, unknown>;

  if (typeof domain !== 'string' || typeof path !== 'string' || typeof key !== 'string') {
    throw new Error('Invalid cookie');
  }

  return { domain, path, key };
};

/** The id plus what the user saw, which the update compares with the stored cookie. */
const toSnapshot = (input: unknown): CookieFields => ({ ...(input as CookieFields), ...toCookieId(input) });

const toUrl = (input: unknown): string => {
  if (typeof input !== 'string') {
    throw new Error('Invalid URL');
  }

  return input;
};

export const registerCookieHandlers = (): void => {
  registerHandler('renderer:list-cookies-for-url', async ([url]) => listCookiesForUrl(toUrl(url)));

  // For the add form, which needs the host but no cookie values
  registerHandler('renderer:get-cookie-host', async ([url]) => getCookieHost(toUrl(url)));

  registerHandler('renderer:add-cookie', async ([cookie]) => addCookie(cookie));

  registerHandler('renderer:update-cookie', async ([original, cookie]) => updateCookie(toSnapshot(original), cookie));

  registerHandler('renderer:delete-cookie', async ([id]) => removeCookie(toCookieId(id)));
};
