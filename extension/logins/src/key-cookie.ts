// Remembers the key of the logins, so that nobody has to type a password after each reload.
//
// It is in a cookie, because Chromium encrypts those on the disk with a key of the system, and nothing else that a page
// can write. A cookie of the session ends with the browser. All ports of the same host get to see cookies, but the key
// alone opens nothing: what it opens is in the storage of this page. See docs/logins.md.

/** The browser does not let any subdomain write one with this name, so no app in a preview can. */
const NAME = '__Host-cauldron-key';
const RULES = 'Path=/; Secure; SameSite=Strict';
/** Chromium keeps none for longer. It counts from the last start. In seconds. */
const LONGEST = 400 * 24 * 60 * 60;
/** Chromium writes cookies to the disk within half a minute. Nothing may be locked with a key that is not there yet. */
const SAFE_AFTER = 60_000;

/** `once` ends with the browser. A `new` one stays, and opens nothing yet. */
type Kind = 'once' | 'stays' | 'new';
interface Kept {
  kind: Kind;
  key: string;
  since: number;
}

/** What a page has. Tests have something else. */
export interface CookieJar {
  read(): string;
  write(cookie: string): void;
  /** Calls this when any cookie has changed, also if another tab has done it. */
  onChange(call: () => void, signal: AbortSignal): void;
}

export const pageJar: CookieJar = {
  read: () => document.cookie,
  write: (cookie) => void (document.cookie = cookie),
  onChange: (call, signal) => (globalThis as { cookieStore?: EventTarget }).cookieStore?.addEventListener('change', call, { signal }),
};

export class KeyCookie {
  readonly #jar: CookieJar;
  /** Whether this key opens the logins right now, or whether none does if it is empty. */
  isRight: (key: string) => Promise<boolean> = async () => true;
  #kept: Kept | undefined;

  constructor(jar: CookieJar, signal: AbortSignal) {
    this.#jar = jar;
    this.#kept = this.#read();
    // The time starts again with each window.
    if (this.#kept && this.#kept.kind !== 'once') this.#write(this.#kept);
    jar.onChange(() => void this.#onChange(), signal);
  }

  /**
   * Another window has another key now. Or an app in a container has changed the cookie, because all ports of this host
   * can do that, or somebody has deleted it in the browser's settings. As long as a window is open, nothing is lost by
   * that.
   */
  async #onChange(): Promise<void> {
    const now = this.#read();
    const before = this.#kept;
    if (before && now?.key === before.key) this.#kept = now;
    if (now?.key === before?.key) return;
    const isOurs = !before || (now && (now.kind === 'new' || (await this.isRight(now.key).catch(() => false))));
    // Something else can have happened in the meantime.
    if (this.#kept !== before || this.#read()?.key !== now?.key) return;
    if (isOurs) this.#kept = now?.key ? now : undefined;
    else this.#write(before);
  }

  /** Undefined if there is none. */
  get key(): string | undefined {
    return this.#kept?.key || undefined;
  }

  /** The key that everything can be locked with, after `wait` milliseconds. */
  get next(): { key: string; wait: number } | undefined {
    if (this.#kept?.kind !== 'new') return undefined;
    const { key, since } = this.#kept;
    // The clock of the PC can have gone back.
    return { key, wait: Math.min(Math.max(since + SAFE_AFTER - Date.now(), 0), SAFE_AFTER) };
  }

  /** Returns whether the browser has taken it. A page of a Chrome extension has no cookies. */
  keep(kind: Kind, key: string): boolean {
    this.#kept = { kind, key, since: Date.now() };
    this.#write(this.#kept);
    return this.#read()?.key === key;
  }

  /** An empty one, so that the other windows do not bring the old one back. */
  forget(): void {
    this.#kept = undefined;
    this.#write({ kind: 'once', key: '', since: 0 });
  }

  #write({ kind, key, since }: Kept): void {
    this.#jar.write(`${NAME}=${kind}.${since}.${key}; ${RULES}${kind === 'once' ? '' : `; Max-Age=${LONGEST}`}`);
  }

  #read(): Kept | undefined {
    const entry = this.#jar.read().split('; ').find((entry) => entry.startsWith(`${NAME}=`));
    const [kind, since, key] = entry?.slice(NAME.length + 1).split('.') ?? [];
    return key === undefined ? undefined : { kind: kind as Kind, key, since: Number(since) };
  }
}
