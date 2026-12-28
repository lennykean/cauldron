// The cookies of app previews that scripts may not see (HttpOnly).
//
// A service worker cannot set cookies with its answers, and it cannot see such cookies. So they
// stay here, and never reach the browser. All others are in the browser, where scripts find them.
// As with a real localhost, all ports share their cookies.

export interface Cookie {
  name: string;
  value: string;
  path: string;
  /** Milliseconds since 1970. Null means until the machine stops. */
  expires: number | null;
  httpOnly: boolean;
  secure: boolean;
  sameSite: SameSite;
}

/** Which requests from other sites it goes along with: none, only visits, or all of them. */
export type SameSite = 'strict' | 'lax' | 'none';

/** Longer ones are ignored, as in browsers. */
const MAX_SIZE = 4096;
/** Chrome keeps 180 for each site. */
const MAX_COOKIES = 180;
/** Nobody can set a cookie for longer than 400 days. */
const MAX_AGE = 400 * 24 * 3600 * 1000;

/**
 * Reads a `Set-Cookie` header with the rules of RFC 6265bis for a page at localhost. Returns null
 * if a browser would ignore it. A cookie that `expires` in the past is to be deleted.
 */
export function readCookie(header: string, target: string, now = Date.now()): Cookie | null {
  const [pair = '', ...rest] = header.split(';');
  const equals = pair.indexOf('=');
  const name = pair.slice(0, Math.max(0, equals)).trim();
  const value = pair.slice(equals + 1).trim();
  if ((!name && !value) || name.length + value.length > MAX_SIZE || /[\0-\x08\x0a-\x1f\x7f]/.test(name + value)) return null;
  const attributes = new Map(rest.map((attribute) => {
    const [, key = '', text = ''] = /^([^=]*)=?(.*)$/s.exec(attribute)!;
    return [key.trim().toLowerCase(), text.trim()];
  }));
  const domain = attributes.get('domain')?.replace(/^\./, '').toLowerCase();
  if (domain && domain !== 'localhost') return null;
  const secure = attributes.has('secure');
  const sameSite = /^(strict|none)$/i.exec(attributes.get('samesite') ?? '')?.[0].toLowerCase() as 'strict' | 'none' | undefined;
  if (sameSite === 'none' && !secure) return null;
  const givenPath = attributes.get('path');
  const path = givenPath?.startsWith('/') ? givenPath : defaultPath(target);
  if (/^__(secure|host)-/i.test(name) && !secure) return null;
  if (/^__host-/i.test(name) && (path !== '/' || domain)) return null;
  return { name, value, path, expires: readExpiry(attributes, now), httpOnly: attributes.has('httponly'), secure, sameSite: sameSite ?? 'lax' };
}

/** For `document.cookie`, which can set everything but `HttpOnly`. */
export function writeCookie({ name, value, path, expires, secure, sameSite }: Cookie): string {
  const lasts = expires === null ? '' : `; expires=${new Date(expires).toUTCString()}`;
  return `${name}=${value}; path=${path}${lasts}; samesite=${sameSite}${secure ? '; secure' : ''}`;
}

function readExpiry(attributes: Map<string, string>, now: number): number | null {
  const age = attributes.get('max-age');
  if (age !== undefined && /^-?\d+$/.test(age)) return Number(age) <= 0 ? 0 : Math.min(now + Number(age) * 1000, now + MAX_AGE);
  const date = Date.parse(attributes.get('expires') ?? '');
  return Number.isNaN(date) ? null : Math.min(date, now + MAX_AGE);
}

/** The folder of the page that set the cookie. */
function defaultPath(target: string): string {
  const path = target.replace(/[?#].*$/s, '');
  return path.slice(0, Math.max(1, path.lastIndexOf('/')));
}

const isUnder = (target: string, path: string) =>
  target === path || (target.startsWith(path) && (path.endsWith('/') || /^[/?#]/.test(target.slice(path.length))));

export class CookieJar {
  /** By path and name, in the order in which they were made. */
  readonly #cookies = new Map<string, Cookie>();

  set(cookie: Cookie, now = Date.now()): void {
    if (cookie.expires !== null && cookie.expires <= now) return void this.delete(cookie);
    this.#cookies.set(keyOf(cookie), cookie);
    if (this.#cookies.size > MAX_COOKIES) this.#cookies.delete(this.#cookies.keys().next().value!);
  }

  delete(cookie: Pick<Cookie, 'name' | 'path'>): boolean {
    return this.#cookies.delete(keyOf(cookie));
  }

  clear(): void {
    this.#cookies.clear();
  }

  /** Those that belong into a request, in the order of browsers: longer paths first. */
  find(target: string, now = Date.now()): Cookie[] {
    for (const cookie of this.#cookies.values()) if (cookie.expires !== null && cookie.expires <= now) this.delete(cookie);
    return [...this.#cookies.values()]
      .filter(({ path }) => isUnder(target, path))
      .sort((one, other) => other.path.length - one.path.length);
  }
}

const keyOf = ({ name, path }: Pick<Cookie, 'name' | 'path'>) => `${path}\n${name}`;
