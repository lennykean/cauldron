// cauldron-bridge, the program that connects containers with this PC and the internet, and what
// containers cannot reach without it.

import { isUnsupported, type Bridge, type CauldronClient, type NetworkState, type Refusal } from '@cauldron/api-client';
import type { Action } from '../protocol.ts';
import { Cell } from './cell.ts';

const RETRY_AFTER = 1000;

/** Undefined until the engine has answered. Null if it has no such thing, like a real Docker. */
export type Outside = NetworkState | null | undefined;

export async function followOutside(cauldron: CauldronClient, outside: Cell<Outside>, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      for await (const state of await cauldron.network.follow({ signal })) outside.set(state);
    } catch (error) {
      if (isUnsupported(error)) return outside.set(null);
    }
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
  }
}

/**
 * - `off`: nobody wants to use it.
 * - `waiting`: it does not run yet, or does not run any more. The page finds it by itself.
 * - `stuck`: it runs, and somebody has to do something.
 */
export type Stage = 'off' | 'waiting' | 'stuck' | 'on';

export function stageOf(bridge: Bridge | null | undefined): Stage {
  if (!bridge) return 'off';
  if (bridge.status === 'on') return 'on';
  return bridge.problem && bridge.problem !== 'unreachable' ? 'stuck' : 'waiting';
}

// Active requests already have a row with the number on this PC.
export function pendingForwards({ requested = [], ports }: NetworkState) {
  return requested.filter(({ container, port }) => !ports.some((open) => open.openedBy === 'request' && open.container === container && open.port === port));
}

/** Another program on the PC has the port that this container publishes. */
export const isTaken = (outside: Outside, container: string, port: number, protocol: 'tcp' | 'udp' = 'tcp'): boolean =>
  !!outside?.refused.some((refusal) => refusal.reason === 'portInUse' && refusal.container === container && refusal.port === port && (refusal.protocol ?? 'tcp') === protocol);

/** Whether `http://localhost:PORT` on the PC leads to this container. */
export function isOnPc(outside: Outside, container: string, port: number): boolean {
  if (outside?.bridge?.status !== 'on' || isTaken(outside, container, port)) return false;
  return outside.ports.some((open) => open.container === container && open.hostPort === port && open.onThisPc === 'open');
}

/** Static pages and a Docker proxy both lack a preview origin. Only a real Docker has no Cauldron network. */
export const canPreview = (home: string | null | undefined, outside: Outside, container: string, port: number): boolean =>
  !!home || (home === undefined && outside === null) || isOnPc(outside, container, port);

/** Opening the bridge view must never reconnect a bridge that has since closed. */
export function previewBridgeAction(outside: Outside): Action {
  return outside?.bridge?.status === 'on' ? { action: 'open', view: 'bridge', params: {} } : { action: 'bridge', on: true };
}

/** What containers could not reach and still cannot, each thing once, and the newest first. */
export function refusals(outside: Outside): Refusal[] {
  const isOn = stageOf(outside?.bridge) === 'on';
  const newest = new Map<string, Refusal>();
  for (const refusal of outside?.refused ?? []) {
    const { container, reason, host, port } = refusal;
    // Ports are not something that a container reaches. The rest was before the bridge was there.
    if (reason === 'portInUse' || (isOn && reason !== 'blocked')) continue;
    newest.set(JSON.stringify([container, host, port]), refusal);
  }
  return [...newest.values()].sort((a, b) => b.time - a.time);
}

/** For example `db.example.com:5432`. Everybody expects 80 and 443. */
export const placeOf = ({ host, port }: Refusal): string => (port === null || port === 80 || port === 443 ? host : `${host.includes(':') ? `[${host}]` : host}:${port}`);

/** The option that lets containers go there. Without one, being on is enough, or nothing helps. */
export function optionFor({ blocked }: Refusal): string | undefined {
  const option = blocked?.option ?? '';
  // The user pastes it into a terminal, and what a container has done leads to it.
  return /^--allow [\da-f.:]+$/i.test(option) ? option : undefined;
}

/** What is special about it. Most only need the bridge. */
export function reasonFor({ blocked, reason }: Refusal): string {
  if (blocked) return sentence(blocked.what);
  return reason === 'siteRefuses' ? 'Blocks web pages' : '';
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export const hasOption = (command: string, option: string): boolean => ` ${command} `.includes(` ${option} `);

/** The command with one more option, unless it has it already. */
export const withOption = (command: string, option: string): string => (hasOption(command, option) ? command : `${command} ${option}`);
