// Requests over HTTP that Node sends for a page or for a container. Every address is checked right before
// the connection opens, also after a redirect: neither of them must reach what is in the user's own network.

import http, { type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { HostSockets } from './way-out-node.ts';

export interface OutgoingOptions {
  sockets: HostSockets;
  /** The `User-Agent`. */
  agent: string;
  /** Addresses that the user has named in the settings, such as `http://127.0.0.1:5001`. They need no check. */
  trusted?: string[];
}

export interface Sending {
  /** What it sends is still open: `end` or `pipe` ends it. */
  request: http.ClientRequest;
  answer: Promise<IncomingMessage>;
}

export class Outgoing {
  readonly #options: OutgoingOptions;
  readonly #trusted: Set<string>;
  readonly #agents: { 'http:': http.Agent; 'https:': https.Agent };

  constructor(options: OutgoingOptions) {
    this.#options = options;
    this.#trusted = new Set(options.trusted?.map((address) => new URL(address).origin));
    const settings: https.AgentOptions = {
      keepAlive: true,
      maxSockets: 16,
      lookup: (name, { all }, callback) => {
        options.sockets.lookup(name).then(
          (addresses) => (all ? callback(null, addresses.map((address) => ({ address, family: 4 }))) : callback(null, addresses[0]!, 4)),
          (error) => callback(error, '', 4),
        );
      },
    };
    this.#agents = { 'http:': new http.Agent(settings as http.AgentOptions), 'https:': new https.Agent(settings) };
  }

  close(): void {
    this.#agents['http:'].destroy();
    this.#agents['https:'].destroy();
  }

  /** Throws a `BlockedError` if nobody has allowed this address. `timeout` is how long the server may say nothing. */
  open(url: URL, method: string, headers: OutgoingHttpHeaders, timeout: number): Sending {
    const { sockets, agent } = this.#options;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const isTrusted = this.#trusted.has(url.origin);
    // For an address there is no lookup that could check it.
    if (isIP(host) && !isTrusted) sockets.check(host);
    if (host === 'localhost' && !isTrusted) sockets.check('127.0.0.1');
    const { promise: answer, resolve, reject } = Promise.withResolvers<IncomingMessage>();
    const protocol = url.protocol as 'http:' | 'https:';
    const request = (protocol === 'https:' ? https : http).request(url, {
      method,
      headers: Object.fromEntries(Object.entries({ 'user-agent': agent, ...headers }).filter(([, value]) => value !== undefined)),
      agent: this.#agents[protocol],
      ...(host === 'localhost' ? { host: '127.0.0.1' } : {}),
    });
    request.setTimeout(timeout, () => request.destroy(new Error(`${url.host} does not answer`)));
    request.on('response', resolve);
    request.on('error', reject);
    return { request, answer };
  }
  /** Sends on a body while it arrives. */
  async pass(url: URL, method: string, headers: OutgoingHttpHeaders, body: Readable, timeout: number): Promise<IncomingMessage> {
    const { request, answer } = this.open(url, method, headers, timeout);
    body.pipe(request);
    // Without this, the other server would wait for the rest.
    body.on('close', () => body.readableEnded || request.destroy(new Error('The rest is missing')));
    // A page only listens when it has sent everything, also if nobody wants the rest.
    const drop = () => body.unpipe(request).resume();
    request.on('close', drop);
    let isWanted = false;
    try {
      const { statusCode } = await answer;
      // Git's servers begin with their answer while they still read.
      isWanted = statusCode! < 300;
      return await answer;
    } finally {
      if (!isWanted) await finished(drop());
    }
  }
}
