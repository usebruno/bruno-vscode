import { beforeEach, describe, expect, it } from 'vitest';
import { addCookie, clearDomainCookies, listCookies, listCookiesForUrl, removeCookie, updateCookie } from './cookie-operations';
import { addCookieToJar, cookieJar, getCookieStringForUrl } from './cookies';
import { setExtensionContext } from '../store/cookies';

const state: Record<string, unknown> = {};

const context = {
  globalState: {
    get: <T>(key: string, defaultValue?: T) => (key in state ? (state[key] as T) : defaultValue),
    update: (key: string, value: unknown) => {
      state[key] = value;

      return Promise.resolve();
    }
  }
};

setExtensionContext(context as never);

const cookie = {
  key: 'session',
  value: 'abc',
  domain: 'example.com',
  path: '/',
  expires: null,
  secure: false,
  httpOnly: false,
  hostOnly: true
};

describe('cookie operations', () => {
  beforeEach(() => {
    cookieJar.removeAllCookiesSync();
    delete state['cookies.data'];
  });

  it('adds a host-only cookie that subdomains do not receive', async () => {
    await addCookie(cookie);

    expect(getCookieStringForUrl('http://example.com/')).toBe('session=abc');
    expect(getCookieStringForUrl('http://api.example.com/')).toBe('');
    expect(state['cookies.data']).toHaveProperty(['example.com']);
  });

  it('sends a cookie that includes subdomains to them', async () => {
    await addCookie({ ...cookie, hostOnly: false });

    expect(getCookieStringForUrl('http://api.example.com/')).toBe('session=abc');
  });

  it('shares localhost cookies across ports', async () => {
    await addCookie({ ...cookie, domain: 'localhost:3000' });

    expect(getCookieStringForUrl('http://localhost:4000/')).toBe('session=abc');
  });

  it('matches the path and the Secure flag', async () => {
    await addCookie({ ...cookie, path: '/api', secure: true });

    expect(getCookieStringForUrl('https://example.com/api/users')).toBe('session=abc');
    expect(getCookieStringForUrl('https://example.com/')).toBe('');
    expect(getCookieStringForUrl('http://example.com/api')).toBe('');
  });

  it('keeps SameSite', async () => {
    await addCookie({ ...cookie, sameSite: 'strict' });

    const [{ cookies }] = await listCookies();

    expect(cookies[0].sameSite).toBe('strict');
  });

  it('refuses a duplicate', async () => {
    await addCookie(cookie);

    await expect(addCookie({ ...cookie, value: 'other' })).rejects.toThrow('already exists');
    expect(getCookieStringForUrl('http://example.com/')).toBe('session=abc');
  });

  it('updates a value', async () => {
    await addCookie(cookie);
    await updateCookie(cookie, { ...cookie, value: 'new' });

    expect(getCookieStringForUrl('http://example.com/')).toBe('session=new');
  });

  it('renames a cookie without leaving the old one', async () => {
    await addCookie(cookie);
    await updateCookie(cookie, { ...cookie, key: 'renamed' });

    expect(getCookieStringForUrl('http://example.com/')).toBe('renamed=abc');
  });

  it('refuses to rename over another cookie', async () => {
    await addCookie(cookie);
    await addCookie({ ...cookie, key: 'theme', value: 'dark' });

    await expect(updateCookie(cookie, { ...cookie, key: 'theme' })).rejects.toThrow('already exists');

    const { cookies } = await listCookiesForUrl('http://example.com/');

    expect(cookies.map(({ key, value }) => `${key}=${value}`)).toEqual(['session=abc', 'theme=dark']);
  });

  it('refuses to overwrite a cookie that changed since it was opened', async () => {
    await addCookie(cookie);
    await updateCookie(cookie, { ...cookie, value: 'from-server' });

    await expect(updateCookie(cookie, { ...cookie, value: 'stale' })).rejects.toThrow('changed while you were editing');
    expect(getCookieStringForUrl('http://example.com/')).toBe('session=from-server');
  });

  it('refuses to delete a cookie that changed since it was listed', async () => {
    await addCookie(cookie);
    await updateCookie(cookie, { ...cookie, value: 'from-server' });

    await expect(removeCookie(cookie)).rejects.toThrow('changed since it was listed');
    expect(getCookieStringForUrl('http://example.com/')).toBe('session=from-server');
  });

  it('keeps a Max-Age deadline through an edit', async () => {
    addCookieToJar('session=abc; Path=/; Max-Age=3600', 'https://example.com/');

    const [listed] = (await listCookiesForUrl('https://example.com/')).cookies;

    expect(listed!.expires).not.toBeNull();

    await updateCookie(listed!, { ...listed, value: 'new' });

    const [updated] = (await listCookiesForUrl('https://example.com/')).cookies;

    expect(updated).toMatchObject({ value: 'new', expires: listed!.expires });
  });

  it('reports a change that could not be stored', async () => {
    const { update } = context.globalState;
    context.globalState.update = () => Promise.reject(new Error('disk full'));

    await expect(addCookie(cookie)).rejects.toThrow('could not be saved');

    context.globalState.update = update;
  });

  it('removes one cookie, then clears the domain', async () => {
    await addCookie(cookie);
    await addCookie({ ...cookie, key: 'theme', value: 'dark' });
    await addCookie({ ...cookie, key: 'lang', value: 'pt' });
    await removeCookie(cookie);

    expect(getCookieStringForUrl('http://example.com/')).not.toContain('session');

    await clearDomainCookies('example.com');

    expect(await listCookies()).toEqual([]);
  });

  it('lists the cookies a URL host can receive', async () => {
    await addCookie({ ...cookie, key: 'own', domain: 'api.example.com' });
    await addCookie({ ...cookie, key: 'shared', hostOnly: false });
    await addCookie({ ...cookie, key: 'parent-only' });
    await addCookie({ ...cookie, key: 'unrelated', domain: 'other.com' });

    const { host, cookies } = await listCookiesForUrl('https://api.example.com:8080/users?a=1');

    expect(host).toBe('api.example.com');
    expect(cookies.map(({ key }) => key)).toEqual(['own', 'shared']);
  });

  it('edits a cookie of an IPv6 host', async () => {
    await addCookie({ ...cookie, domain: '[::1]:3000' });

    const { cookies } = await listCookiesForUrl('http://[::1]:3000/');
    await updateCookie(cookies[0]!, { ...cookies[0], value: 'new' });

    expect(getCookieStringForUrl('http://[::1]:4000/')).toBe('session=new');
  });

  it.each([
    ['a header injection', { value: 'a; admin=1' }],
    ['a past expiration', { expires: '2000-01-01T00:00:00.000Z' }],
    ['a public suffix shared by many sites', { domain: 'co.uk', hostOnly: false }],
    ['SameSite None without Secure', { sameSite: 'none' }],
    ['a __Host- cookie without Secure', { key: '__Host-id' }]
  ])('refuses %s', async (_name, change) => {
    await expect(addCookie({ ...cookie, ...change })).rejects.toThrow();
    expect(await listCookies()).toEqual([]);
  });
});
