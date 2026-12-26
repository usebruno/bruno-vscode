import type { CookieFields, CookieId } from '@bruno-types';

import { addCookie, getCookieHost, listCookiesForUrl, removeCookie, updateCookie } from '../utils/cookie-operations';
import { broadcastToAllWebviews, registerRestrictedHandler } from './handlers';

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

/** Tells every webview to reload its list, also after a failure, as the jar may have changed. */
const announcingChange = async (change: Promise<void>): Promise<void> => {
  try {
    await change;
  } finally {
    // Carries no cookie data
    broadcastToAllWebviews('main:cookies-changed');
  }
};

export const registerCookieHandlers = (): void => {
  registerRestrictedHandler('renderer:list-cookies-for-url', async ([url]) => listCookiesForUrl(toUrl(url)));

  // For the add form, which needs the host but no cookie values
  registerRestrictedHandler('renderer:get-cookie-host', async ([url]) => getCookieHost(toUrl(url)));

  registerRestrictedHandler('renderer:add-cookie', async ([cookie]) => announcingChange(addCookie(cookie)));

  registerRestrictedHandler('renderer:update-cookie', async ([original, cookie]) =>
    announcingChange(updateCookie(toSnapshot(original), cookie)));

  registerRestrictedHandler('renderer:delete-cookie', async ([original]) => announcingChange(removeCookie(toSnapshot(original))));
};
