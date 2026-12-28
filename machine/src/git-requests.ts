// Git's requests to the outside, for programs in containers.
//
// A setting (tool-settings.ts) makes Git speak to servers such as github.com without encryption. That never
// leaves this PC: the gateway hands these connections over, and from here the requests go on over HTTPS. If
// the server wants a login, the engine has it, and asks the person first if the project may not use it yet.
// So `git push` works, and nothing in the container ever sees the login. docs/logins.md has the rules.

import { BadRequest, CONTINUE, getHeader, keepsAlive, type RequestHead, RequestReader, writeResponse } from '../../scry/src/http.ts';
import type { Connection, Endpoint, OutgoingConnection } from './gossamer.ts';
import { readCall, type GitAnswer, type GitCall, type GitRequest, type GitServers } from './git-servers.ts';

/** What the engine has to know to find a login. */
export interface SignIn {
  /** The ID of the container whose program needs it. */
  container: string;
  /** The program that has connected, or 0 if nobody knows it. */
  pid: number;
  /** `https://github.com/acme/shop.git` */
  address: string;
  /** Git wants to push. */
  write: boolean;
  /** What the server calls itself: `GitHub`. */
  realm: string | null;
  /** The ID of a login that the server has just refused. */
  refused: string | null;
  /** Only one that may be used already. Nobody is asked. */
  isSilent: boolean;
}

export interface Login {
  id: string;
  account: string;
  secret: string;
}

/** There is no login for this. The message is for the person in front of the program. */
export class NoLogin extends Error {
  /** Somebody has said no. Otherwise nobody could be asked, and Git may look for a login itself. */
  readonly isNo: boolean;

  constructor(message: string, isNo: boolean) {
    super(message);
    this.isNo = isNo;
  }
}

export interface GitRequestsOptions extends GitServers {
  /** Which program in a container has a connection open at this end. 0 if it is gone. */
  programOf?(container: string, from: Endpoint): number;
  /** Asks the engine. Fails with `NoLogin`. After an abort, nobody waits for the answer any more. */
  signIn(request: SignIn, signal: AbortSignal): Promise<Login>;
}

/** The end of a connection that is in a container. */
type Caller = Pick<OutgoingConnection, 'container' | 'from'>;

/** Says that nobody sits in front of the program. tool-settings.ts makes Git send it. */
export const SILENT = 'cauldron-silent';

/**
 * While the bridge is off, Cauldron's own Git sends its requests to Scry and puts the server in front of the path
 * (cli/tools/curl): `/http/github.com:80/acme/shop.git/info/refs`.
 */
const THROUGH_SCRY = /^\/http\/([a-z0-9.-]+):(\d+)(?=\/)/i;

/** A page has to keep a push in memory. */
const LARGEST = 256 * 1024 * 1024;
/** Small pieces of a body are put together until they have this size. */
const PART = 4 * 1024 * 1024;
const LONGEST_LINE = 16 * 1024;
/** If a server refuses new logins again and again, something else is wrong. */
const TRIES = 3;
const REMEMBERED = 1000;

export class GitRequests {
  readonly #options: GitRequestsOptions;
  readonly #hosts = new Map<string, readonly string[]>();
  /** Where a login was needed the last time. There it goes along at once, which saves a round trip. */
  readonly #private = new Set<string>();

  constructor(options: GitRequestsOptions) {
    this.#options = options;
  }

  /**
   * From now on, the requests of this container to these servers come here. Programs that run already may know
   * others, so nothing is taken away.
   */
  use(container: string, hosts: readonly string[]): void {
    this.#hosts.set(container, [...new Set([...this.hostsOf(container), ...hosts])]);
  }

  forget(container: string): void {
    this.#hosts.delete(container);
  }

  hostsOf(container: string): readonly string[] {
    return this.#hosts.get(container) ?? [];
  }

  /** For a moment of the machine. */
  save(): [container: string, hosts: readonly string[]][] {
    return [...this.#hosts];
  }

  restore(hosts: [container: string, hosts: readonly string[]][]): void {
    this.#hosts.clear();
    for (const [container, names] of hosts) this.#hosts.set(container, names);
  }

  /** Which server a program means with this name and port. Null if its requests do not belong here. */
  serverAt(container: string, name: string, port: number): string | null {
    const host = port === 80 ? name.toLowerCase() : `${name.toLowerCase()}:${port}`;
    return this.hostsOf(container).includes(host) ? host : null;
  }

  /**
   * Answers a connection if Git has opened it. Otherwise returns the connection as if nobody had looked at
   * it: any program can want something from port 80 of these servers. For a connection to Scry, `host` is null.
   */
  async take({ container, from }: Caller, host: string | null, connection: Connection): Promise<Connection | null> {
    const { line, readable, gone } = await readBeginning(connection.readable);
    const [, method = '', target = ''] = /^(\S+) (\S+) HTTP\/1\.[01]\r?\n/.exec(line) ?? [];
    const pass = { ...connection, readable, reset: () => connection.reset() };
    if (host === null) {
      const [, name = '', port = ''] = THROUGH_SCRY.exec(target) ?? [];
      host = this.serverAt(container, name, Number(port));
      if (!host) return pass;
    }
    if (!readCall(method, target.replace(THROUGH_SCRY, ''))) return pass;
    void this.#serve({ container, from }, host, readable, connection.writable, gone);
    return null;
  }

  async #serve(caller: Caller, host: string, readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>, gone: AbortSignal): Promise<void> {
    const reader = new RequestReader(readable);
    const writer = writable.getWriter();
    try {
      for (let goesOn = true; goesOn; ) {
        const request = await reader.next();
        if (!request) break;
        goesOn = await this.#answer(caller, host, request, reader, writer, gone);
      }
      await writer.close();
    } catch {
      // The program has ended, or the server has broken off in the middle of its answer.
      await writer.abort().catch(() => {});
    } finally {
      await reader.cancel();
    }
  }

  /** Returns whether another request can follow. */
  async #answer(caller: Caller, host: string, { ...request }: RequestHead, reader: RequestReader, writer: WritableStreamDefaultWriter<Uint8Array>, gone: AbortSignal): Promise<boolean> {
    const say = (status: number, text: string, goesOn = false) => {
      const headers: [string, string][] = [['Content-Type', 'text/plain; charset=utf-8']];
      return writeResponse(writer, request, { status, reason: '', headers }, encoder.encode(`${text}\n`), goesOn);
    };
    request.target = request.target.replace(THROUGH_SCRY, '');
    const call = readCall(request.method, request.target);
    if (!call) return say(404, 'Only Git can use this way');
    let body: Blob | undefined;
    try {
      if (getHeader(request.headers, 'expect')?.toLowerCase() === '100-continue') await writer.write(CONTINUE);
      body = await readBody(reader.body(request));
    } catch (error) {
      if (error instanceof BadRequest) return say(error.status, error.message);
      throw error;
    }
    const goesOn = keepsAlive(request);
    const headers = Object.fromEntries(request.headers.map(([name, value]) => [name.toLowerCase(), value]));
    try {
      const { status, type, encoding, challenge, moved, body: data } = await this.#send(caller, call, { host, method: request.method, target: request.target, headers, body, signal: gone });
      const answer: [string, string][] = [['Content-Type', type], ['Cache-Control', 'no-cache']];
      if (encoding) answer.push(['Content-Encoding', encoding]);
      if (challenge) answer.push(['WWW-Authenticate', challenge]);
      if (moved) answer.push(['Location', `${this.#nameFor(caller.container, moved)}/info/refs?service=${call.service}`]);
      return await writeResponse(writer, request, { status, reason: '', headers: answer }, data, goesOn);
    } catch (error) {
      if (gone.aborted) throw error;
      if (error instanceof NoLogin) return say(403, error.message, goesOn);
      return say(502, `${host} cannot be reached: ${(error as Error).message}`);
    }
  }

  /** Sends it with the login that it needs. */
  async #send({ container, from }: Caller, call: GitCall, request: GitRequest): Promise<GitAnswer> {
    const { signIn, programOf } = this.#options;
    const { signal, host, headers } = request;
    const send = (login: Login | null) => this.#options.send(login ? { ...request, headers: { ...headers, authorization: basic(login) } } : request);
    // Git has a login of its own, from the address or from somebody at its prompt.
    if (headers.authorization) return send(null);
    const wants: SignIn = {
      container,
      // The connection is open for as long as Git waits.
      pid: programOf?.(container, from) ?? 0,
      address: `https://${host}${call.repository}`,
      write: call.service === 'git-receive-pack',
      realm: null,
      refused: null,
      isSilent: false,
    };
    const place = `${container} ${wants.address} ${call.service}`;
    let login = this.#private.has(place) ? await signIn({ ...wants, isSilent: true }, signal!).catch(() => null) : null;
    for (let tries = 0; ; tries++) {
      const answer = await send(login);
      if (answer.status !== 401 || tries === TRIES) return answer;
      const realm = /\brealm="?([^"]*)/i.exec(answer.challenge ?? '')?.[1] ?? null;
      const isSilent = headers[SILENT] !== undefined;
      try {
        login = await signIn({ ...wants, realm, refused: login?.id ?? null, isSilent }, signal!);
      } catch (error) {
        // As without Cauldron: Git asks its helpers, and then in the terminal.
        if (error instanceof NoLogin && !error.isNo) return { ...answer, body: new Blob([`${error.message}\n`]).stream() };
        throw error;
      }
      await answer.body.cancel();
      if (this.#private.size >= REMEMBERED) this.#private.clear();
      this.#private.add(place);
    }
  }

  /** Git goes on at the new address of a repository. It should come here again. */
  #nameFor(container: string, moved: string): string {
    const { host, pathname } = new URL(moved);
    return this.hostsOf(container).includes(host) ? `http://${host}${pathname}` : moved;
  }
}

const encoder = new TextEncoder();

/** The name and the token can have any letters, and this is for bytes. */
const basic = ({ account, secret }: Login): string => `Basic ${btoa(String.fromCharCode(...encoder.encode(`${account}:${secret}`)))}`;

/** A Blob, because a browser does not keep it in the memory of the page. */
async function readBody(pieces: AsyncIterable<Uint8Array<ArrayBuffer>> | undefined): Promise<Blob | undefined> {
  if (!pieces) return undefined;
  const parts: Blob[] = [];
  let part: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  let total = 0;
  for await (const piece of pieces) {
    part.push(piece);
    size += piece.length;
    total += piece.length;
    if (total > LARGEST) throw new BadRequest(413, `Cauldron can send at most ${LARGEST >> 20} MB at once. Push fewer commits at a time`);
    if (size < PART) continue;
    parts.push(new Blob(part));
    [part, size] = [[], 0];
  }
  return new Blob([...parts, ...part]);
}

/**
 * Reads the first line and gives everything back. It also reads ahead, so that somebody notices at once when
 * the program ends: a person may be looking at a question that nobody needs an answer to any more.
 */
async function readBeginning(source: ReadableStream<Uint8Array>): Promise<{ line: string; readable: ReadableStream<Uint8Array>; gone: AbortSignal }> {
  const reader = source.getReader();
  const gone = new AbortController();
  const read = async (): Promise<Uint8Array | undefined> => {
    try {
      const { value } = await reader.read();
      if (!value) gone.abort(new Error('The program has ended'));
      return value;
    } catch (error) {
      gone.abort(error);
      throw error;
    }
  };
  const pieces: Uint8Array[] = [];
  let line = '';
  for (let piece; !line.includes('\n') && line.length < LONGEST_LINE; ) {
    piece = await read().catch(() => undefined);
    if (!piece) break;
    pieces.push(piece);
    line += String.fromCharCode(...piece.subarray(0, LONGEST_LINE));
  }
  const readable = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const piece = pieces.shift() ?? (gone.signal.aborted ? undefined : await read());
      if (piece) controller.enqueue(piece);
      else controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 1 });
  return { line, readable, gone: gone.signal };
}
