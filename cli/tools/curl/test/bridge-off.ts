// What is outside of a container while cauldron-bridge is off: only Scry, as in Cauldron's
// extension. The machine loads this in place of its own network, which has the sockets of this
// PC when it runs in Node.
//
// The address of this module ends with ?FILE, the certificate that signed those of the server.
import { readFileSync } from 'node:fs';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import type { KernelGossamer } from '../../../../machine/src/kernel-gossamer.ts';
import { Gateway } from '../../../../machine/src/outside.ts';
import { type HelpedRequest, Scry, type Upstream } from '../../../../scry/src/scry.ts';

/** A name for this PC that nobody can look up. Containers get a placeholder for it, as for all public names. */
export const SITE = 'site.example';

/** Does what the extension's service worker does: it changes the headers as told, and says what Chrome hides from `fetch`. */
async function fetchLikeChrome({ method, url: address, headers, requestRules, body }: HelpedRequest, ca: string): Promise<Upstream> {
  const url = new URL(address);
  const fields = new Headers(headers);
  for (const { header, operation, value } of requestRules) operation === 'set' ? fields.set(header, value!) : fields.delete(header);
  fields.set('Host', url.host);
  const data = body === undefined ? null : Buffer.from(await new Response(body).arrayBuffer());
  if (data) fields.set('Content-Length', String(data.length));

  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
  https.request({
    host: '127.0.0.1', port: url.port || 443, servername: url.hostname, path: url.pathname + url.search, method, ca,
    headers: Object.fromEntries(fields),
  }, resolve).on('error', reject).end(data);
  // Without a response, the request has failed.
  const answer = await promise.catch(() => undefined);
  if (!answer) return {};
  const { statusCode = 0, statusMessage, rawHeaders } = answer;
  const meta = {
    statusCode, statusLine: `HTTP/1.1 ${statusCode} ${statusMessage}`,
    responseHeaders: rawHeaders.flatMap((name, index) => (index % 2 ? [] : [[name, rawHeaders[index + 1]!] as [string, string]])),
  };
  // Chrome shows nothing of a redirect that it does not follow.
  if ([301, 302, 303, 307, 308].includes(statusCode)) {
    answer.resume();
    return { response: Response.error(), meta };
  }
  const hasNoBody = [204, 304].includes(statusCode);
  return { response: new Response(hasNoBody ? null : (Readable.toWeb(answer) as ReadableStream), { status: statusCode }), meta };
}

export function createWorld(gossamer: KernelGossamer): void {
  const authority = readFileSync(decodeURIComponent(new URL(import.meta.url).search.slice(1)), 'utf8');
  gossamer.outside = new Gateway(gossamer, {
    scry: new Scry({ fetch: (request) => fetchLikeChrome(request, authority) }, { addressPolicy: { allowAllLocal: true } }),
    // The user would see this.
    onRefused: (refusal) => console.warn(`refused: ${JSON.stringify(refusal)}`),
  });
}
