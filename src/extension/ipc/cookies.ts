import type { CookieId } from '@bruno-types';

import { addCookie, listCookiesForUrl, removeCookie, updateCookie } from '../utils/cookie-operations';
import { registerHandler } from './handlers';

const toCookieId = (input: unknown): CookieId => {
  const { domain, path, key } = (input ?? {}) as Record<string, unknown>;

  if (typeof domain !== 'string' || typeof path !== 'string' || typeof key !== 'string') {
    throw new Error('Invalid cookie');
  }

  return { domain, path, key };
};

export const registerCookieHandlers = (): void => {
  registerHandler('renderer:list-cookies-for-url', async ([url]) => {
    if (typeof url !== 'string') {
      throw new Error('Invalid URL');
    }

    return listCookiesForUrl(url);
  });

  registerHandler('renderer:add-cookie', async ([cookie]) => addCookie(cookie));

  registerHandler('renderer:update-cookie', async ([id, cookie]) => updateCookie(toCookieId(id), cookie));

  registerHandler('renderer:delete-cookie', async ([id]) => removeCookie(toCookieId(id)));
};
