// Fetches files from the web for `ADD https://…` in Dockerfiles. No program in a container does that, so
// the same rules have to be here: nothing of the user goes along, and their own network is out of reach.

import { checkStaticAddress, type AddressPolicy } from '../../scry/src/address.ts';
import { RuntimeError, type WebFile } from './types.ts';

interface FetchOptions extends RequestInit {
  /** Chrome then sends nothing to an address in the user's network, also after a redirect. */
  targetAddressSpace?: 'public';
}

export async function download(url: string, method: 'GET' | 'HEAD', signal?: AbortSignal, policy?: AddressPolicy): Promise<WebFile> {
  const failed = (why: string) => new RuntimeError('failed', `cannot download ${url}: ${why}`);
  if (!URL.canParse(url)) throw failed('this is not a valid address');
  const place = new URL(url);
  if (checkStaticAddress(place, policy)) throw failed(`${place.hostname} is on this PC or in a private network`);
  const options: FetchOptions = {
    method,
    signal: signal ?? null,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    // The browser may have the file, but it has to ask whether it is still the same.
    cache: 'no-cache',
  };
  if (!policy) options.targetAddressSpace = 'public';
  try {
    const { status, ok, headers, body } = await fetch(url, options).then(readAll);
    return {
      status,
      // A `W/` only says that the file could be packed in another way.
      etag: headers.get('etag')?.replace(/^W\//, '') ?? null,
      modified: Date.parse(headers.get('last-modified') ?? '') || null,
      size: ok ? body.size : 0,
      data: (ok ? body : new Blob()).stream(),
    };
  } catch (error) {
    signal?.throwIfAborted();
    // Browsers do not say why. Node does.
    const { cause } = error as Error;
    const why = cause instanceof Error ? cause.message : 'nobody answers there, or the site does not let web pages read from it';
    throw failed(`${why}. If cauldron-bridge is on, RUN wget can do it`);
  }
}

/** The length in the headers can be that of a compressed file, and a web page cannot see that. */
async function readAll(response: Response) {
  const { status, ok, headers } = response;
  return { status, ok, headers, body: await response.blob() };
}
