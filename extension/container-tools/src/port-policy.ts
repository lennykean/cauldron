// Pure filtering, VS Code / devcontainer.json port-forwarding policy, and HTTP detection for open-port notices.

import type { EnvironmentPort, EnvironmentPortAttributes, OpenPort } from '@cauldron/api-client';
import { DEBUGGER_PORTS } from '@cauldron/shared';

export type PortForwardAction = 'notify' | 'openPreview' | 'silent' | 'ignore';

export interface PortAttributeConfig {
  onAutoForward?: string;
  protocol?: string;
  label?: string;
}

/** Well-known non-HTTP ports (databases, queues, mail, DNS, gRPC) and debugger ports. */
const NON_WEB_PORTS = new Set([
  // Databases, queues, mail, directory, RPC (matches desktop/src/model/ports.ts)
  21, 22, 25, 53, 110, 143, 389, 465, 587, 636, 993, 995, 1433, 1521, 1883, 2181, 2379, 3306, 4222,
  5432, 5672, 6379, 6432, 6650, 7687, 8883, 9042, 9092, 11211, 26257, 27017, 28015, 33060, 50051,
  ...DEBUGGER_PORTS,
]);

/**
 * Whether an open port should never trigger a preview notice: ephemeral ports (agents, MCP, random LSP/test sockets),
 * known database/debugger ports, or ports explicitly owned by Cauldron itself (such as the agent editor bridge).
 */
export function isSkippedPort(port: Pick<OpenPort, 'port' | 'hostPort' | 'openedBy'>, ignored: ReadonlySet<number> = new Set()): boolean {
  if (ignored.has(port.port) || ignored.has(port.hostPort)) return true;
  if (port.openedBy === 'program' && (port.port >= 32768 || port.hostPort >= 32768)) return true;
  return NON_WEB_PORTS.has(port.port);
}

/** Matches a numeric port (`"5173"`, `"localhost:5173"`) or numeric range (`"5000-5999"`) key; regex/command-line patterns are not matched. */
function matchesPortKey(key: string, port: number): boolean {
  const trimmed = key.trim();
  const portPart = trimmed.includes(':') ? trimmed.slice(trimmed.lastIndexOf(':') + 1) : trimmed;
  if (/^\d+$/.test(portPart)) return Number(portPart) === port;
  const range = /^(\d+)-(\d+)$/.exec(portPart);
  if (range) {
    const low = Number(range[1]);
    const high = Number(range[2]);
    return port >= low && port <= high;
  }
  return false;
}

/**
 * Maps VS Code / devcontainer `onAutoForward` values to Cauldron's actions;
 * `openBrowser` and `openBrowserOnce` normalize to `notify` instead of opening an external browser tab automatically.
 */
function normalizeAction(value: string | undefined): PortForwardAction | undefined {
  switch (value) {
    case 'ignore':
      return 'ignore';
    case 'silent':
      return 'silent';
    case 'openPreview':
      return 'openPreview';
    case 'notify':
    case 'openBrowser':
    case 'openBrowserOnce':
      return 'notify';
    default:
      return undefined;
  }
}

/** How long a port must stay closed before reopening triggers a new notice (covers `node --watch`, `nodemon`, `cargo watch`). */
export const PORT_NOTICE_GRACE_MS = 30_000;

/**
 * Persisted per-key port-notice state:
 * - `string`: currently open and settled by that dispatch token (shared across windows so a stale rejection cannot clear a newer delivery)
 * - `null`: currently open and settled without a dispatch token (legacy record or non-toast settlement)
 * - `number`: epoch ms when the port closed (held for `PORT_NOTICE_GRACE_MS` to absorb watcher restarts)
 */
export type ClaimedPortEntry = string | number | null;
export type ClaimedPorts = Record<string, ClaimedPortEntry>;

/**
 * Syncs settled `${container}/${port}` keys against currently active ports without claiming unhandled keys yet:
 * - Settled ports that closed record `closedAt` and expire once closed for `graceMs`.
 * - Settled ports that reopen within `graceMs` stay settled (covers `node --watch`, `nodemon`, `cargo watch`).
 * - Active ports not currently settled are returned in `pending` so callers can probe and settle them after delivery.
 */
export function syncClaimedPorts(
  known: Readonly<ClaimedPorts>,
  activeKeys: readonly string[],
  now: number,
  graceMs = PORT_NOTICE_GRACE_MS,
): { next: ClaimedPorts; pending: string[] } {
  const active = new Set(activeKeys);
  const next: ClaimedPorts = {};
  const pending: string[] = [];

  for (const [key, entry] of Object.entries(known)) {
    if (active.has(key)) continue;
    if (entry === null || typeof entry === 'string') {
      next[key] = now;
    } else if (now - entry < graceMs) {
      next[key] = entry;
    }
  }

  for (const key of active) {
    const previous = Object.hasOwn(known, key) ? known[key] : undefined;
    if (previous === undefined || (typeof previous === 'number' && now - previous >= graceMs)) {
      pending.push(key);
    } else if (typeof previous === 'string') {
      next[key] = previous;
    } else {
      next[key] = null;
    }
  }

  return { next, pending };
}

/** Marks a `${container}/${port}` key as settled (with an optional dispatch token for cross-window safe rollback). */
export function markPortClaimed(known: Readonly<ClaimedPorts>, key: string, token?: string): ClaimedPorts {
  return { ...known, [key]: token && token.length > 0 ? token : null };
}

/**
 * Updates claimed `${container}/${port}` keys for a project, remembering closed ports for `graceMs`
 * so file-watcher restarts (`node --watch`, `nodemon`, `cargo watch`) do not repeat notices.
 */
export function updateClaimedPorts(
  known: Readonly<ClaimedPorts>,
  activeKeys: readonly string[],
  now: number,
  graceMs = PORT_NOTICE_GRACE_MS,
): { next: ClaimedPorts; newlyOpened: string[] } {
  const { next, pending } = syncClaimedPorts(known, activeKeys, now, graceMs);
  for (const key of pending) next[key] = null;
  return { next, newlyOpened: pending };
}

export interface PortPolicyInput {
  port: number;
  autoForwardPorts: boolean;
  portsAttributes?: Readonly<Record<string, PortAttributeConfig>>;
  otherPortsAttributes?: PortAttributeConfig;
  devcontainerPorts?: readonly Pick<EnvironmentPort, 'port' | 'endPort' | 'onAutoForward'>[];
  devcontainerOtherPorts?: Pick<EnvironmentPortAttributes, 'onAutoForward'> | null;
}

/**
 * Resolves how to react when `port` opens, obeying `remote.autoForwardPorts`, numeric/range entries in
 * `remote.portsAttributes` and `devcontainer.json` `portsAttributes` (regex/command-line patterns are ignored),
 * and `otherPortsAttributes`. `openBrowser` and `openBrowserOnce` normalize to `notify`.
 */
export function portForwardAction({ port, autoForwardPorts, portsAttributes, otherPortsAttributes, devcontainerPorts, devcontainerOtherPorts }: PortPolicyInput): PortForwardAction {
  if (!autoForwardPorts) return 'ignore';

  if (portsAttributes) {
    // Prefer exact port match over range match.
    const exact = portsAttributes[String(port)] ?? portsAttributes[`localhost:${port}`];
    const fromExact = normalizeAction(exact?.onAutoForward);
    if (fromExact) return fromExact;
    for (const [key, config] of Object.entries(portsAttributes)) {
      if (matchesPortKey(key, port)) {
        const action = normalizeAction(config?.onAutoForward);
        if (action) return action;
      }
    }
  }

  if (devcontainerPorts) {
    // Prefer an exact single-port entry over a range entry.
    const exact = devcontainerPorts.find((entry) => entry.port === port && entry.endPort == null);
    const fromExact = normalizeAction(exact?.onAutoForward ?? undefined);
    if (fromExact) return fromExact;
    for (const entry of devcontainerPorts) {
      if (entry.endPort != null && port >= entry.port && port <= entry.endPort) {
        const fromRange = normalizeAction(entry.onAutoForward ?? undefined);
        if (fromRange) return fromRange;
      }
    }
  }

  return normalizeAction(otherPortsAttributes?.onAutoForward) ?? normalizeAction(devcontainerOtherPorts?.onAutoForward ?? undefined) ?? 'notify';
}

/** Whether the first bytes returned to an HTTP HEAD probe look like an HTTP response (`HTTP/`). */
export function isHttpResponse(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && bytes[0] === 0x48 && bytes[1] === 0x54 && bytes[2] === 0x54 && bytes[3] === 0x50 && bytes[4] === 0x2f;
}
