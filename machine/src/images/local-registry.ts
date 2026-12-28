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
  const clients = new Map<string, HttpClient>();

  const clientFor = ({ host, port }: URL): HttpClient => {
    let client = clients.get(host);
    if (!client) {
      const connect = async () => {
        const connection = await published(Number(port || 80));
        if (!connection) throw new NotPublished(host);
        return connection;
      };
      clients.set(host, (client = new HttpClient(connect)));
    }
    return client;
  };

  async function ask(url: URL, { method = 'GET', headers, body, signal, onSent }: Parameters<Fetch>[1]): Promise<Response> {
    const list: HeaderList = [['Host', url.host], ...new Headers(headers)];
    if (body instanceof URLSearchParams) list.push(['Content-Type', 'application/x-www-form-urlencoded']);
    const { status, statusText, ...answer } = await clientFor(url).request({
      method,
      target: url.pathname + url.search,
      headers: list,
      body: body instanceof Blob ? body : body ? new Blob([String(body)]) : null,
      ...(signal && { signal }),
      ...(onSent && { onSent }),
    });
    return new Response(answer.body as ReadableStream<Uint8Array<ArrayBuffer>> | null, { status, statusText, headers: answer.headers });
  }

  return async (address, init) => {
    let url = new URL(address);
    for (let redirects = 0; isLocal(url.host); redirects++) {
      let response: Response;
      try {
        response = await ask(url, init);
      } catch (error) {
        if (onPc && error instanceof NotPublished) break;
        throw error;
      }
      const place = response.headers.get('location');
      const isRedirect = response.status > 300 && response.status < 400;
      if (!isRedirect || !place || redirects === MAX_REDIRECTS) return response;
      await response.body?.cancel();
      const next = new URL(place, url);
      if (next.host !== url.host) init = withoutLogin(init);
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
