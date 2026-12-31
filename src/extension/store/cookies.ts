import * as vscode from 'vscode';
import { Cookie } from 'tough-cookie';
import crypto from 'crypto';
import { encryptString, decryptString } from '../utils/encryption';
// Use the shared cookieJar from utils/cookies to ensure cookies are shared across the system
import { cookieJar } from '../utils/cookies';

const DEBOUNCE_MS = 5000;

interface StoredCookie {
  key?: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  [key: string]: unknown;
}

interface CookiesByDomain {
  [domain: string]: StoredCookie[];
}

interface SerializedCookieJar {
  cookies: StoredCookie[];
}

/** The jar's store, which the tough-cookie types here do not declare */
interface CookieJarWithStore {
  store: { putCookie: (cookie: Cookie, callback: (err: Error | null) => void) => void };
}

// VS Code extension context - must be set during activation
let extensionContext: vscode.ExtensionContext | null = null;

export function setExtensionContext(context: vscode.ExtensionContext): void {
  extensionContext = context;
}

class CookiesStore {
  private saveTimerId: NodeJS.Timeout | null = null;
  private debounceStart: number | null = null;
  private passkey: string | null = null;

  private generatePasskey(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  private getFromStorage<T>(key: string, defaultValue: T): T {
    if (!extensionContext) {
      return defaultValue;
    }
    return extensionContext.globalState.get<T>(key, defaultValue);
  }

  private setInStorage<T>(key: string, value: T): Thenable<void> {
    if (!extensionContext) {
      console.error('Extension context not set, cannot save to storage');
      return Promise.reject(new Error('Cookie storage is not available'));
    }
    return extensionContext.globalState.update(key, value);
  }

  initializeEncryption(): void {
    try {
      let encryptedPasskey = this.getFromStorage<string | null>('cookies.encryptedPasskey', null);

      if (!encryptedPasskey) {
        const passkey = this.generatePasskey();
        encryptedPasskey = encryptString(passkey);
        if (!encryptedPasskey) {
          console.warn('Failed to encrypt new passkey, falling back to unencrypted cookies');
          this.passkey = null;
          return;
        }
        this.setInStorage('cookies.encryptedPasskey', encryptedPasskey).then(undefined, () => {
          console.warn('Failed to store the cookie passkey');
        });
      }

      this.passkey = decryptString(encryptedPasskey);
      if (!this.passkey) {
        console.warn('Failed to decrypt passkey, falling back to unencrypted cookies');
      }
    } catch (err) {
      console.warn('Failed to initialize encryption, falling back to unencrypted cookies:', err);
      this.passkey = null;
    }
  }

  getCookies(): StoredCookie[] {
    const cookieStore = this.getFromStorage<CookiesByDomain>('cookies.data', {});
    const decryptedCookies: StoredCookie[] = [];

    Object.values(cookieStore).forEach((domainCookies) => {
      if (!Array.isArray(domainCookies)) return;

      domainCookies.forEach((cookie) => {
        try {
          const decryptedCookie: StoredCookie = {
            ...cookie,
            value: decryptString(cookie.value, this.passkey)
          };
          decryptedCookies.push(decryptedCookie);
        } catch (err) {
          console.warn('Failed to process cookie:', cookie?.key, err);
          decryptedCookies.push({
            ...cookie,
            value: ''
          });
        }
      });
    });

    return decryptedCookies;
  }

  setCookies(cookies: SerializedCookieJar): Thenable<void> {
    const cookiesByDomain: CookiesByDomain = {};

    cookies.cookies.forEach((cookie) => {
      try {
        if (!cookiesByDomain[cookie.domain]) {
          cookiesByDomain[cookie.domain] = [];
        }

        cookiesByDomain[cookie.domain].push({
          ...cookie,
          value: encryptString(cookie.value, this.passkey)
        });
      } catch (err) {
        console.warn('Failed to process cookie for storage:', cookie?.key, err);
        if (!cookiesByDomain[cookie.domain]) {
          cookiesByDomain[cookie.domain] = [];
        }
        cookiesByDomain[cookie.domain].push(cookie);
      }
    });

    return this.setInStorage('cookies.data', cookiesByDomain);
  }

  initializeCookies(): void {
    if (this.passkey === null) {
      this.initializeEncryption();
    }
    try {
      const storedCookies = this.getCookies();

      if (Array.isArray(storedCookies) && storedCookies.length) {
        storedCookies.forEach((cookie) => this.loadCookieIntoJar(cookie));
      }
    } catch (err) {
      console.warn('Failed to initialize cookies:', err);
    }
  }

  loadCookieIntoJar(rawCookie: StoredCookie): void {
    try {
      // Use type assertion as fromJSON exists but types may not include it
      const cookie = (Cookie as unknown as { fromJSON: (json: unknown) => Cookie | null }).fromJSON(rawCookie);
      if (!cookie?.domain) {
        return;
      }

      // Expired cookies are not brought back
      if (cookie.TTL() <= 0) {
        return;
      }

      // Put back as saved. Rebuilding a Set-Cookie header loses the host-only flag and SameSite.
      cookie.domain = cookie.canonicalizedDomain();
      cookie.path = cookie.path || '/';
      (cookieJar as unknown as CookieJarWithStore).store.putCookie(cookie, (err) => {
        if (err) {
          console.warn('Failed to load cookie:', rawCookie?.key, err.message);
        }
      });
    } catch (err) {
      console.warn('Failed to load cookie:', rawCookie?.key, (err as Error)?.message);
    }
  }

  writeCookieJar(): void {
    this.persist().then(undefined, (err) => {
      console.warn('Failed to save cookie jar:', (err as Error)?.message);
    });
  }

  /** Writes the jar now and resolves once VS Code has stored it. */
  async persist(): Promise<void> {
    const serialized = cookieJar.serializeSync() as SerializedCookieJar;
    await this.setCookies(serialized);
  }

  saveCookieJar(immediate = false): void {
    if (immediate) {
      if (this.saveTimerId) {
        clearTimeout(this.saveTimerId);
        this.saveTimerId = null;
      }
      this.debounceStart = null;
      this.writeCookieJar();
      return;
    }

    if (!this.debounceStart) {
      this.debounceStart = Date.now();
    }

    if (this.saveTimerId) {
      clearTimeout(this.saveTimerId);
    }

    this.saveTimerId = setTimeout(() => {
      this.writeCookieJar();
      this.saveTimerId = null;
    }, DEBOUNCE_MS);
  }
}

export const cookiesStore = new CookiesStore();
export { CookiesStore };
