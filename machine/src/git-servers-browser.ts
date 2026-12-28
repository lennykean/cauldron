// Git's requests from a page. They go through the page's own server, which makes them again: see server/git.ts.

import { PASSED, type GitAnswer, type GitRequest, type GitServers } from './git-servers.ts';

export class PageGitServers implements GitServers {
  /** For example `/git/`. */
  readonly #way: string;

  constructor(way: string) {
    this.#way = way;
  }

  async send({ host, method, target, headers, body, signal }: GitRequest): Promise<GitAnswer> {
    const passed = PASSED.flatMap((name): [string, string][] => (headers[name] ? [[name, headers[name]]] : []));
    const { status, headers: given, body: data } = await fetch(`${this.#way}${host}${target}`, {
      method,
      headers: passed,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      ...(body && { body }),
      ...(signal && { signal }),
    });
    const moved = given.get('x-cauldron-moved');
    return {
      // The browser would follow a redirect without a word.
      status: moved ? 301 : status,
      type: given.get('content-type') ?? 'text/plain',
      encoding: null,
      challenge: given.get('www-authenticate'),
      moved,
      body: data ?? new Blob([]).stream(),
    };
  }
}
