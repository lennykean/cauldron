// Git's requests from Node. Only Git's own protocol gets through in both directions: this also answers
// pages (server/git.ts), and must not be a way for them to read anything else.

import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { isHost, PASSED, readCall, readMove, type GitAnswer, type GitRequest, type GitServers } from './git-servers.ts';
import { Outgoing } from './outgoing-node.ts';
import type { HostSockets } from './way-out-node.ts';

export interface NodeGitServersOptions {
  sockets: HostSockets;
  /** Other addresses for servers, for example `{ 'github.com': 'http://127.0.0.1:3000' }`. For tests. */
  servers?: Record<string, string>;
}

/** The request or the answer is not Git's. */
export class NotGit extends Error {
  readonly isRequest: boolean;

  constructor(message: string, isRequest = false) {
    super(message);
    this.isRequest = isRequest;
  }
}

/** GitHub only speaks Git's protocol with programs whose name begins like this. */
const AGENT = 'git/cauldron';
const IDLE_TIMEOUT = 60_000;
/** After the last byte of a push, a server can take a while to check it. */
const CALL_TIMEOUT = 10 * 60_000;
/** Servers explain in a few lines why something does not work, and Git shows them. */
const LONGEST_REASON = 4096;

export class NodeGitServers implements GitServers {
  readonly #servers: Record<string, string>;
  readonly #outgoing: Outgoing;

  constructor({ sockets, servers = {} }: NodeGitServersOptions) {
    this.#servers = servers;
    this.#outgoing = new Outgoing({ sockets, agent: AGENT, trusted: Object.values(servers) });
  }

  close(): void {
    this.#outgoing.close();
  }

  async send({ host, method, target, headers, body, signal }: Omit<GitRequest, 'body'> & { body?: Blob | Readable }): Promise<GitAnswer> {
    const call = readCall(method, target);
    if (!call || !isHost(host)) throw new NotGit('This is not a request of Git', true);
    const url = new URL(`${this.#servers[host]?.replace(/\/$/, '') ?? `https://${host}`}${target}`);
    const kind = call.isFirst ? 'advertisement' : 'result';
    const type = `application/x-${call.service}-${kind}`;
    const all: OutgoingHttpHeaders = {
      ...Object.fromEntries(PASSED.map((name) => [name, headers[name]])),
      accept: call.isFirst ? '*/*' : type,
      'accept-encoding': 'gzip',
    };
    let answer: IncomingMessage;
    if (call.isFirst) {
      const sending = this.#outgoing.open(url, 'GET', all, IDLE_TIMEOUT);
      signal?.addEventListener('abort', () => sending.request.destroy(signal.reason));
      sending.request.end();
      answer = await sending.answer;
    } else {
      const source = body instanceof Blob ? Readable.fromWeb(body.stream() as never) : (body ?? Readable.from([]));
      signal?.addEventListener('abort', () => source.destroy());
      all['content-length'] = body instanceof Blob ? body.size : headers['content-length'];
      answer = await this.#outgoing.pass(url, 'POST', all, source, CALL_TIMEOUT);
    }
    return this.#read(answer, { type, host, target, url });
  }

  async #read(answer: IncomingMessage, { type, host, target, url }: { type: string; host: string; target: string; url: URL }): Promise<GitAnswer> {
    const { statusCode: status = 502, headers } = answer;
    const given = headers['content-type']?.split(';')[0]!.trim().toLowerCase() ?? '';
    const encoding = headers['content-encoding'] ?? null;
    if (status === 200) {
      if (given !== type) {
        answer.destroy();
        throw new NotGit(`${host} does not speak Git's protocol at this address`);
      }
      return { status, type, encoding, challenge: null, moved: null, body: Readable.toWeb(answer) as unknown as GitAnswer['body'] };
    }
    let moved: string | null = null;
    if (status >= 300 && status < 400 && headers.location) {
      answer.destroy();
      const { href, origin } = new URL(headers.location, url);
      const next = origin === url.origin ? href.replace(origin, `https://${host}`) : href;
      moved = readMove(next, target);
      if (!moved) throw new NotGit(`${host} leads to ${next}, which is no repository`);
    }
    const reason = !moved && given === 'text/plain' && !encoding ? await beginning(answer) : '';
    answer.destroy();
    return { status, type: 'text/plain', encoding: null, challenge: headers['www-authenticate'] ?? null, moved, body: new Blob([reason]).stream() };
  }
}

async function beginning(answer: IncomingMessage): Promise<string> {
  let text = Buffer.alloc(0);
  for await (const piece of answer as AsyncIterable<Buffer>) {
    text = Buffer.concat([text, piece]);
    if (text.length >= LONGEST_REASON) break;
  }
  return text.toString('utf8', 0, LONGEST_REASON);
}
