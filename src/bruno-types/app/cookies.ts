/** What identifies a cookie in the jar. */
export interface CookieId {
  domain: string;
  path: string;
  key: string;
}

export interface CookieFields extends CookieId {
  value: string;
  /** ISO 8601, or null for a session cookie. */
  expires: string | null;
  secure: boolean;
  httpOnly: boolean;
  /** True when the cookie is sent to `domain` only, not to its subdomains. */
  hostOnly: boolean;
  sameSite?: 'strict' | 'lax' | 'none';
}

/** The cookies of the jar that belong to the host of a URL. */
export interface UrlCookies {
  host: string;
  cookies: CookieFields[];
}
