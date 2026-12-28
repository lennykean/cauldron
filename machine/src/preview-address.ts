// Every published port has two addresses. The app is told `http://localhost:8080`, as with Docker.
// The browser shows it at `http://8080.cauldron.localhost:2739`, because it cannot reach the other
// one. This translates between them.

/** Names for this PC that apps put into their links. */
const LOCAL = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])$/;

/**
 * What the views of installed extensions have in their address, for the ID of a project, or of a container without one.
 * It stays the same when the container is made again, so the views keep what they have stored. Websites can see it, and
 * learn nothing from it: the ID is random.
 */
export async function ownerOfViews(id: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`views of ${id}`)));
  return [...hash.subarray(0, 6)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export class PreviewAddresses {
  readonly #protocol: string;
  readonly #host: string;

  /** `home` is the origin of the page with the machine, such as `http://cauldron.localhost:2739`. */
  constructor(home: string) {
    const { protocol, host } = new URL(home);
    this.#protocol = protocol;
    this.#host = host;
  }

  /** Where the browser shows a published port. */
  origin(port: number): string {
    return `${this.#protocol}//${port}.${this.#host}`;
  }

  /** The published port that an address leads to, whichever of the two it is. Null for any other address. */
  port(address: string): number | null {
    return this.#portOfPreview(address) ?? localPort(address);
  }

  /** Whether it is a page of Cauldron, and not of an app. */
  isOurs(address: string): boolean {
    const { protocol, host = '' } = URL.parse(address) ?? {};
    return protocol === this.#protocol && `.${host}`.endsWith(`.${this.#host}`) && this.#portOfPreview(address) === null;
  }

  /** Whether it is the page of Cauldron itself, or a view of its own extensions. */
  isCauldron(address: string): boolean {
    return URL.parse(address)?.host === this.#host || (this.isOurs(address) && /^webview-[0-9a-v]{52}\./.test(URL.parse(address)!.host));
  }

  /**
   * In whose window an extension shows this view, as `ownerOfViews` says it. Null for everything else. See
   * editor/overlay/…/installedExtensions/views.ts.
   */
  view(address: string): string | null {
    return (this.isOurs(address) && /^webview-[0-9a-v]{39}([0-9a-f]{12})\./.exec(URL.parse(address)!.host)?.[1]) || null;
  }

  /** `http://localhost:8080/x` becomes `http://8080.cauldron.localhost:2739/x`. Null for other addresses. */
  toPreview(address: string): string | null {
    const port = localPort(address);
    return port === null ? null : this.origin(port) + rest(address);
  }

  /** The other way around. */
  toLocal(address: string): string | null {
    const port = this.#portOfPreview(address);
    return port === null ? null : localOrigin(port) + rest(address);
  }

  #portOfPreview(address: string): number | null {
    const { protocol, host } = URL.parse(address) ?? {};
    const label = protocol === this.#protocol && host?.endsWith(`.${this.#host}`) ? host.slice(0, -this.#host.length - 1) : '';
    return /^[1-9]\d{0,4}$/.test(label) ? Number(label) : null;
  }
}

/** The address as the app knows it. */
export const localOrigin = (port: number) => `http://${localHost(port)}`;

/** As in the `Host` header. */
export const localHost = (port: number) => (port === 80 ? 'localhost' : `localhost:${port}`);

/** The port, if the address leads to this PC. */
export function localPort(address: string): number | null {
  const url = URL.parse(address);
  return url?.protocol === 'http:' && LOCAL.test(url.hostname) ? Number(url.port || 80) : null;
}

function rest(address: string): string {
  const { pathname, search, hash } = new URL(address);
  return pathname + search + hash;
}
