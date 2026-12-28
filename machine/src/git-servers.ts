// What Git says to a server over HTTP, and the way there. A browser does not let pages speak to Git
// servers, so there it goes through the page's own server (git-servers-browser.ts). In Node, it goes there
// directly (git-servers-node.ts).

/** A request of Git, for a server that speaks HTTPS. */
export interface GitRequest {
  /** `github.com`, with the port if it is an unusual one. */
  host: string;
  method: string;
  /** Path and query. */
  target: string;
  /** With names in lower case. Only those in `PASSED` go out. */
  headers: Record<string, string | undefined>;
  body?: Blob;
  signal?: AbortSignal;
}

export interface GitAnswer {
  status: number;
  type: string;
  /** How `body` is packed, such as `gzip`. Null if it is not, or if the browser has unpacked it. */
  encoding: string | null;
  /** What the server wants from somebody without a login: `Basic realm="GitHub"`. */
  challenge: string | null;
  /** The address that the repository has now, if it has moved: `https://github.com/acme/new-name.git`. */
  moved: string | null;
  /** If the status says that something is wrong: at most a few lines of text, for the user. */
  body: ReadableStream<Uint8Array>;
}

export interface GitServers {
  /** Fails if the server cannot be reached. */
  send(request: GitRequest): Promise<GitAnswer>;
}

/** Everything else says something about the browser or the PC, or is nobody's business. */
export const PASSED = ['authorization', 'content-type', 'content-encoding', 'git-protocol'] as const;

export interface GitCall {
  /** `upload-pack` is for `git fetch`, and `receive-pack` for `git push`. */
  service: 'git-upload-pack' | 'git-receive-pack';
  /** `/acme/shop.git` */
  repository: string;
  /** The first request, which asks what there is. The others have a body. */
  isFirst: boolean;
}

const FIRST = /^(\/[^?#]+)\/info\/refs\?service=(git-(?:upload|receive)-pack)$/;
const NEXT = /^(\/[^?#]+)\/(git-(?:upload|receive)-pack)$/;
/** A server could read these as a part of the path, or as the end of it. */
const TRICKS = /%(?:2f|2e|5c|[01][\da-f]|7f)|[\\\s]/i;

/** Null if this is not one of the three requests that Git makes. */
export function readCall(method: string, target: string): GitCall | null {
  const isFirst = method === 'GET';
  const [, repository, service] = (isFirst ? FIRST : method === 'POST' ? NEXT : null)?.exec(target) ?? [];
  if (!repository || !service || TRICKS.test(target)) return null;
  // Otherwise there is something like `/../` in it.
  if (new URL(target, 'http://git').href !== `http://git${target}`) return null;
  return { service: service as GitCall['service'], repository, isFirst };
}

const HOST = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+(?::\d{1,5})?$/;
export const isHost = (text: string): boolean => HOST.test(text);

/** Where a redirect leads to: the new address of the repository. Null if that is not a repository. */
export function readMove(location: string, target: string): string | null {
  if (!URL.canParse(location)) return null;
  const { protocol, host, pathname, search } = new URL(location);
  const next = readCall('GET', `${pathname}${search}`);
  const isSame = next?.service === readCall('GET', target)?.service;
  return next && isSame && protocol === 'https:' ? `https://${host}${next.repository}` : null;
}
