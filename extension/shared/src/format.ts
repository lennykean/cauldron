import type { ContainerSummary, Port } from '@cauldron/api-client';

export function nameOf({ Id, Names }: Pick<ContainerSummary, 'Id' | 'Names'>): string {
  // Links to other containers add names such as /web/db.
  const name = Names?.find((name) => !name.slice(1).includes('/'));
  return name ? name.slice(1) : Id.slice(0, 12);
}

/** Without a name, for example after its tag moved to a newer image, Docker sends the id. */
export function imageOf({ Image }: Pick<ContainerSummary, 'Image'>): string {
  return Image.startsWith('sha256:') ? Image.slice(7, 19) : Image;
}

/**
 * For example `running (healthy)` or `exited (1)`. Docker's own text also says how long ago
 * that was, which would soon be wrong. The code says nothing about a program that did not end by itself.
 */
export function stateOf({ State, Status, EndedBy, Doing }: ContainerSummary): string {
  if (Doing && State !== 'restarting') return Doing;
  if (EndedBy) return 'stopped';
  const detail = State === 'exited' ? /^Exited \((\d+)\)/ : /\((healthy|unhealthy|health: starting)\)$/;
  const [, text] = detail.exec(Status) ?? [];
  return text ? `${State} (${text})` : State;
}

/** In the format of `docker ps`. */
export function portText({ IP, PrivatePort, PublicPort, Type }: Port): string {
  if (!PublicPort) return `${PrivatePort}/${Type}`;
  return `${hostOf(IP)}:${PublicPort}->${PrivatePort}/${Type}`;
}

/** Where a browser can open the port, if that makes sense. */
export function portUrl({ IP, PublicPort, Type }: Port): string | undefined {
  if (!PublicPort || Type !== 'tcp') return undefined;
  // One name for all addresses that lead there, so that the same port is the same preview.
  const isHere = !IP || ['0.0.0.0', '::', '127.0.0.1', '::1'].includes(IP);
  return `http://${isHere ? 'localhost' : hostOf(IP)}:${PublicPort}/`;
}

function hostOf(ip = '0.0.0.0'): string {
  return ip.includes(':') ? `[${ip}]` : ip;
}
