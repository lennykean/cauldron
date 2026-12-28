// What to say when there is no connection to the engine. For work on the panel and the editor, there can be a real
// Docker behind the development proxy instead, and then this also makes the connection.

import { ApiError, ConnectionError, WebSocketConnection, type Connection } from '@cauldron/api-client';

/** The proxy prints its address with the access token: `http://127.0.0.1:23750/#...`. */
export function connectToProxy(address: string): Connection {
  const { origin, hash } = new URL(address);
  return new WebSocketConnection(origin, hash.slice(1));
}

export function isAddress(text: string): boolean {
  return /^http:\/\/127\.0\.0\.1:\d+\/?#\w+$/.test(text);
}

export interface Problem {
  title: string;
  /** What to do about it. */
  text: string;
  /** The user has to enter another address of the proxy. Otherwise waiting can be enough. */
  needsAddress: boolean;
}

export const problems = {
  starting: {
    title: 'Cauldron is still starting',
    text: 'This can take a minute.',
    needsAddress: false,
  },
  noEngine: {
    title: 'Cauldron does not answer',
    text: 'Reopen Cauldron if this stays.',
    needsAddress: false,
  },
  noProxy: {
    title: 'The proxy is not running',
    text: 'Run "npm run proxy" in the extension folder, then enter the address that it prints.',
    needsAddress: true,
  },
  oldToken: {
    title: 'The access token has expired',
    text: 'Enter the address that the proxy printed last.',
    needsAddress: true,
  },
  noDocker: {
    title: 'Docker is not running',
    text: 'Cauldron reconnects by itself.',
    needsAddress: false,
  },
  noAnswer: {
    title: 'Docker does not answer',
    text: 'Cauldron reconnects by itself.',
    needsAddress: false,
  },
  other: {
    title: 'Cannot connect to Docker',
    text: '',
    needsAddress: false,
  },
} satisfies Record<string, Problem>;

export type ProblemName = keyof typeof problems;

/** Says why there is no connection. `detail` is what Docker or the browser said. */
export function explain(error: unknown, usesProxy: boolean): { name: ProblemName; detail: string } {
  const isLate = error instanceof DOMException && error.name === 'TimeoutError';
  if (!usesProxy) return isLate ? { name: 'starting', detail: '' } : { name: 'noEngine', detail: messageOf(error) };
  if (error instanceof ConnectionError) return { name: 'noProxy', detail: `${error.message}.` };
  if (error instanceof ApiError && error.status === 401) return { name: 'oldToken', detail: '' };
  if (error instanceof ApiError && error.status === 502) return { name: 'noDocker', detail: error.message };
  if (isLate) return { name: 'noAnswer', detail: '' };
  return { name: 'other', detail: messageOf(error) };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
