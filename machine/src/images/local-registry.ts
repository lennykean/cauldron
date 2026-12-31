// A registry that runs in a container. With Docker, `docker push localhost:5000/app` goes to the port that a container
// has published. A page must not look for that on the PC, where another program can have the same port.

import { HttpClient, type HeaderList } from '../http.ts';
import { ImageError, type PortConnection } from '../types.ts';
import { isLocal } from './registry.ts';

/** As the browser's own, with something that that one cannot do. */
export type Fetch = (url: string, init: RequestInit & { onSent?(bytes: number): void }) => Promise<Response>;

/** A registry can send downloads to a server for files. */
const MAX_REDIRECTS = 5;

class NotPublished extends ImageError {
  constructor(host: string) {
    super('failed', `Get "http://${host}/v2/": dial tcp ${host}: connect: connection refused (no container publishes this port)`);
  }
}

/**
 * `published` connects to a port of this computer. What no container has goes to `onPc`. Without that, a registry in a
 * container cannot send anybody to other places either: that would be a way into the network of the PC.
 */
export function localFetch(published: (port: number) => Promise<PortConnection | null>, onPc?: typeof fetch): Fetch {
  return registryFetch(async ({ host, port }) => {
    const connection = await published(Number(port || 80));
    if (!connection) throw new NotPublished(host);
    return connection;
  }, false, onPc);
}

/** The caller opens a certificate-checked TLS stream to the named server. */
export function bridgeFetch(connect: (host: string, port: number, signal?: AbortSignal) => Promise<PortConnection>): Fetch {
  return registryFetch(({ hostname, port }, signal) => connect(hostname.replace(/^\[|\]$/g, ''), Number(port || 443), signal), true);
}

function registryFetch(open: (url: URL, signal?: AbortSignal) => Promise<PortConnection>, external: boolean, onPc?: typeof fetch): Fetch {
  const clients = new Map<string, HttpClient>();

  // A pooled connection outlives the request and must not retain its path or query.
  const clientFor = (origin: string): HttpClient => {
    let client = clients.get(origin);
    if (!client) {
      const server = new URL(origin);
      client = new HttpClient(signal => open(server, signal));
      clients.set(origin, client);
    }
    return client;
  };

  async function ask(url: URL, { method = 'GET', headers, body, signal, onSent }: Parameters<Fetch>[1]): Promise<Response> {
    const list: HeaderList = [['Host', url.host], ...new Headers(headers)];
    if (body instanceof URLSearchParams) list.push(['Content-Type', 'application/x-www-form-urlencoded']);
    const { status, statusText, ...answer } = await clientFor(url.origin).request({
      method,
      target: url.pathname + url.search,
      headers: list,
      body: body instanceof Blob ? body : body ? new Blob([String(body)]) : null,
      ...(signal && { signal }),
      ...(onSent && { onSent }),
    });
    const response = new Response(answer.body as ReadableStream<Uint8Array<ArrayBuffer>> | null, { status, statusText, headers: answer.headers });
    // Upload locations can be relative to the final address after a redirect.
    Object.defineProperty(response, 'url', { value: url.href });
    return response;
  }

  return async (address, init) => {
    let url = new URL(address);
    let changedOrigin = false;
    for (let redirects = 0; external || isLocal(url.host); redirects++) {
      if (external && (url.protocol !== 'https:' || url.username || url.password)) {
        throw new ImageError('failed', 'The bridge requires an HTTPS registry address without embedded credentials.');
      }
      let response: Response;
      try {
        response = await ask(url, init);
      } catch (error) {
        if (onPc && error instanceof NotPublished) break;
        throw error;
      }
      const place = response.headers.get('location');
      // A storage server cannot issue challenges on behalf of the registry.
      if (changedOrigin && response.status === 401) response.headers.delete('www-authenticate');
      const isRedirect = [301, 302, 303, 307, 308].includes(response.status);
      if (!isRedirect || !place || redirects === MAX_REDIRECTS) return response;
      await response.body?.cancel();
      const next = new URL(place, url);
      if ((response.status === 303 && init.method !== 'HEAD') || ([301, 302].includes(response.status) && init.method === 'POST')) {
        init = { ...init, method: 'GET', body: null };
      }
      if (next.origin !== url.origin) {
        // A refresh token can be in the form body as well as the Authorization header.
        if (init.body instanceof URLSearchParams) throw new ImageError('failed', 'Cannot redirect a login to another server.');
        changedOrigin = true;
        init = withoutLogin(init);
      }
      url = next;
    }
    if (onPc) return onPc(url, init);
    throw new ImageError('failed', `the registry in the container sends us to ${url.host}, where Cauldron does not follow it`);
  };
}

function withoutLogin(init: RequestInit): RequestInit {
  const headers = new Headers(init.headers);
  headers.delete('authorization');
  return { ...init, headers };
}
