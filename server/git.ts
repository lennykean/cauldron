// Git servers do not let web pages read their answers. So the server passes on what Git says to them:
//
//   /git/github.com/acme/shop.git/info/refs?service=git-upload-pack
//
// It only knows the three requests of Git's protocol, and only passes on answers in this protocol. So it is no way
// to read anything else, and what comes back can never run as a page of ours. A login only goes to the server that
// the page has named.

import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { NodeGitServers, NotGit, type NodeGitServersOptions } from '../machine/src/git-servers-node.ts';
import { BlockedError } from '../machine/src/way-out.ts';

const KEEP_OUT = {
  'cache-control': 'no-store',
  'content-security-policy': "sandbox; default-src 'none'",
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
};

export class GitProxy {
  readonly #servers: NodeGitServers;

  constructor(options: NodeGitServersOptions) {
    this.#servers = new NodeGitServers(options);
  }

  close(): void {
    this.#servers.close();
  }

  /** Answers a request whose path starts with `/git/`. */
  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const reply = (status: number, headers: OutgoingHttpHeaders) => response.writeHead(status, { ...KEEP_OUT, 'content-type': 'text/plain; charset=utf-8', ...headers });
    try {
      const [, host = '', target = ''] = /^\/git\/([^/?]+)(\/.*)$/.exec(request.url!) ?? [];
      const headers = request.headers as Record<string, string | undefined>;
      const isCall = request.method === 'POST';
      const answer = await this.#servers.send({ host: host.toLowerCase(), method: request.method!, target, headers, ...(isCall && { body: request }) });
      // A page cannot see where a redirect leads to.
      if (answer.moved) return void reply(204, { 'x-cauldron-moved': answer.moved }).end();
      reply(answer.status, {
        ...(answer.status === 200 && { 'content-type': answer.type }),
        ...(answer.encoding && { 'content-encoding': answer.encoding }),
        ...(answer.challenge && { 'www-authenticate': answer.challenge }),
      });
      await pipeline(Readable.fromWeb(answer.body as never), response);
    } catch (error) {
      if (response.headersSent) return void response.destroy();
      const status = error instanceof NotGit && error.isRequest ? 404 : error instanceof BlockedError ? 403 : 502;
      reply(status, {}).end(`${(error as Error).message}\n`);
    }
  }
}
