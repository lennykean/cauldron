// In the place of `request-light`, which npm's extension has for its registry. The page would ask from the network of the
// person. A project has its own, with its own rules, so the container asks.

import { getHost } from '@cauldron/node-api';

/** Cauldron's own, because many images have none. */
const CURL = '/opt/cauldron/bin/curl';
const SECONDS = '10';

interface Request {
  url?: string;
  headers?: Record<string, string>;
}

export async function xhr({ url = '', headers = {} }: Request): Promise<{ responseText: string; status: number }> {
  if (!url.startsWith('https://')) throw { responseText: `${url} is no address of a website`, status: 0 };
  const { env } = getHost();
  const names = Object.entries(headers).flatMap(([name, value]) => ['-H', `${name}: ${value}`]);
  const { stdin, stdout, stderr, ended } = getHost().spawn(CURL, ['-sSfL', '--proto', '=https', '--max-time', SECONDS, ...names, '--', url], { env: { ...env } });
  void stdin.close().catch(() => {});
  const [responseText, reason, { code }] = await Promise.all([new Response(stdout).text(), new Response(stderr).text(), ended]);
  if (code !== 0) throw { responseText: reason, status: 0 };
  return { responseText, status: 200 };
}

/** The proxy is what the container has. */
export function configure(): void {}

export const getErrorStatusDescription = (status: number): string => `Status ${status}`;
