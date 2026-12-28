// Turns the byte counters of connections into requests and replies that travel along the threads.
//
// A request through three containers takes a few milliseconds, and nobody could see that. So
// everything travels slowly, and waits for what has caused it: the web server asks the app only when
// the request has arrived there, and answers when the app's reply is back.

import type { Machine, MachineConnection } from '@cauldron/api-client';

/** What the threads of all connections between the same two have in common. The ends are containers, published ports or hosts outside. */
export interface Link {
  id: string;
  client: string;
  server: string;
}

export interface Pulse {
  link: Link;
  connection: number;
  /** From the server back to the client. */
  reply: boolean;
  bytes: number;
  /** When it is shown to leave and to arrive, on the clock of the machine. */
  start: number;
  end: number;
}

export const portNode = (port: number) => `port/${port}`;
/** Each container has its own, because containers that are far apart can use the same host. */
export const hostNode = (container: string, name: string) => `host/${container}/${name}`;

/** The picture is this much behind, because the machine tells what has happened four times per second. */
export const DELAY = 300;
const TRAVELS_FOR = 520;
/** However long the chain is, it is never further behind than this. */
const LONGEST_WAIT = 3000;
/** What arrived longer ago did not cause what happens now. */
const CAUSES_FOR = 1000;
/** Speeds are the mean of this time. */
const WINDOW = 2000;
/** What one line has moved in one direction between the same two travels in at most so many parts. A load test has thousands. */
const MOST_PARTS = 5;

/** Undefined for connections that stay inside one container, and for questions to Docker's DNS server. */
export function linkOf({ protocol, client, server, published }: MachineConnection): Link | undefined {
  if (protocol === 'unix') return undefined;
  const from = client.container ?? (published === null ? undefined : portNode(published));
  const to = server.container ?? (client.container && !server.address.startsWith('127.') ? hostNode(client.container, server.name ?? server.address) : undefined);
  return from && to && from !== to ? { id: `${from}>${to}`, client: from, server: to } : undefined;
}

interface Moved {
  link: Link;
  connection: number;
  reply: boolean;
  bytes: number;
  time: number;
}

interface Arrival {
  link: string;
  reply: boolean;
  /** When it really happened. */
  time: number;
  /** When it is shown. */
  at: number;
}

export class Traffic {
  /** For each open connection, how many bytes the last line had. */
  #counters = new Map<number, { sent: number; received: number }>();
  readonly #arrivals = new Map<string, Arrival[]>();
  #recent: Moved[] = [];
  #last: number | undefined;
  readonly #travelsFor: number;

  /** How long everything is on its way. */
  constructor(travelsFor = TRAVELS_FOR) {
    this.#travelsFor = travelsFor;
  }

  /** Forgets everything, for a jump in time. */
  reset(): void {
    this.#counters.clear();
    this.#arrivals.clear();
    this.#recent = [];
    this.#last = undefined;
  }

  /** Bytes per second between these two now. */
  speedOf(link: string): { sent: number; received: number } {
    const own = this.#recent.filter((moved) => moved.link.id === link);
    const speed = (reply: boolean) => own.reduce((sum, moved) => (moved.reply === reply ? sum + moved.bytes : sum), 0) / (WINDOW / 1000);
    return { sent: speed(false), received: speed(true) };
  }

  /** What has travelled since the line before. */
  read({ time, connections }: Machine): Pulse[] {
    const first = this.#last === undefined;
    const since = this.#last ?? time;
    this.#last = time;
    const counters = new Map<number, { sent: number; received: number }>();
    const moved: Moved[] = [];
    for (const connection of connections) {
      const link = linkOf(connection);
      if (!link) continue;
      const { id, sent, received, opened } = connection;
      counters.set(id, { sent, received });
      const before = this.#counters.get(id) ?? (first || opened < since ? { sent, received } : { sent: 0, received: 0 });
      if (sent > before.sent) moved.push({ link, connection: id, reply: false, bytes: sent - before.sent, time: connection.sentAt ?? time });
      if (received > before.received) moved.push({ link, connection: id, reply: true, bytes: received - before.received, time: connection.receivedAt ?? time });
    }
    this.#counters = counters;
    const parts = together(moved.sort(byTime)).sort(byTime);
    this.#recent = [...this.#recent.filter((each) => each.time > time - WINDOW), ...parts];
    return parts.map((each) => this.#schedule(each));
  }

  #schedule({ link, connection, reply, bytes, time }: Moved): Pulse {
    const [from, to] = reply ? [link.server, link.client] : [link.client, link.server];
    const start = this.#startOf(from, link, reply, time);
    const end = start + this.#travelsFor;
    const arrivals = (this.#arrivals.get(to) ?? []).filter((arrival) => arrival.time > time - CAUSES_FOR);
    this.#arrivals.set(to, [...arrivals, { link: link.id, reply, time, at: end }]);
    return { link, connection, reply, bytes, start, end };
  }

  #startOf(from: string, link: Link, reply: boolean, time: number): number {
    const arrived = (this.#arrivals.get(from) ?? []).filter((arrival) => arrival.time <= time && arrival.time > time - CAUSES_FOR);
    const request = arrived.findLast((arrival) => !arrival.reply && (!reply || arrival.link === link.id));
    const causes = reply && request ? arrived.filter((arrival) => arrival === request || (arrival.reply && arrival.time >= request.time)) : request ? [request] : [];
    return Math.min(Math.max(time + DELAY, ...causes.map(({ at }) => at)), time + DELAY + LONGEST_WAIT);
  }
}

const byTime = (a: Moved, b: Moved) => a.time - b.time;

/** What has moved at nearly the same time between the same two becomes one, if there is too much of it. */
function together(moved: Moved[]): Moved[] {
  return [...Map.groupBy(moved, ({ link, reply }) => `${link.id}/${reply}`).values()].flatMap((own) => {
    const size = Math.ceil(own.length / MOST_PARTS);
    if (size === 1) return own;
    return Array.from({ length: Math.ceil(own.length / size) }, (_, i) => {
      const part = own.slice(i * size, (i + 1) * size);
      return { ...part[0]!, bytes: part.reduce((sum, { bytes }) => sum + bytes, 0) };
    });
  });
}
