// Runs once for all pages of Cauldron, and brings them together: one has the engine, and the others need ports to
// it. See engine.ts.
//
// Pages of another version have another one of these. All versions share what is stored, so only one of them can have the
// engine, and nobody here hears of that. The locks of the browser show it: see `watch`.

import { SAVING } from './everything-coming.ts';
import type { DurableCheckpointProbe, EnvironmentPhase } from './suspend-policy.ts';

export interface WindowState {
  phase: EnvironmentPhase | 'unavailable';
  message?: string;
  generation?: number;
  filesOnly?: DurableCheckpointProbe['status'];
  actionId?: string;
}

export type Message =
  /** The window that won the engine lock stays in charge while the machine is suspended. */
  | { type: 'manage' }
  | { type: 'initialize'; previous?: WindowState }
  | { type: 'state'; state: WindowState }
  | { type: 'suspend' }
  | { type: 'resume'; actionId: string }
  /** From the page that has started the engine, and on to all. `reason` says why the last one broke. */
  | { type: 'engine'; reason?: string }
  /** From the same page, and on to all: there is no engine any more. `text` is for the user. */
  | { type: 'problem'; text: string }
  /**
   * From a page that needs the engine, and on to the one that has it. It comes with a port. `canAnswer` is only for the
   * page itself: with it, somebody can say what a project may have.
   */
  | { type: 'connect'; name: string; canAnswer: boolean }
  /** The same way: somebody wants to see what is at this port, so it needs a preview. */
  | { type: 'show'; port: number }
  /** The same way: the user wants to try once more after a problem. */
  | { type: 'again' }
  /** From a page that may get the engine, before it asks for it. It has this lock until it is gone. */
  | { type: 'window'; lock: string }
  /** To all: whether a page that is not one of ours has the engine. */
  | { type: 'elsewhere'; isElsewhere: boolean }
  /** From the engine tab when the user clicks Reload: all tabs of this build reload together so none grabs the old engine. */
  | { type: 'reload' };

const windows = new Set<MessagePort>();
/** The page with the engine. */
let engine: MessagePort | undefined;
let controller: MessagePort | undefined;
let state: WindowState | undefined;
let hadEngine = false;
/** The answer to everybody, until the engine starts again. */
let problem: Message | undefined;
/** Until there is an engine. */
const waiting: [Message, MessagePort[]][] = [];
/** The locks of the pages that may get the engine. */
const ours = new Set<string>();
let isWatching = false;
let isElsewhere = false;

function receive(window: MessagePort, message: Message, ports: MessagePort[]): void {
  switch (message.type) {
    case 'manage':
      controller = window;
      engine = undefined;
      controller.postMessage({ type: 'initialize', previous: state } satisfies Message);
      break;
    case 'state':
      if (window !== controller) break;
      state = message.state;
      if (state.phase !== 'running' && state.phase !== 'suspending') engine = undefined;
      tellAll(message);
      break;
    case 'suspend':
    case 'resume':
      if (controller) controller.postMessage(message, ports);
      else ports[0]?.postMessage('Engine unavailable.');
      break;
    case 'connect':
      if (problem) window.postMessage(problem);
      else if (engine) engine.postMessage(message, ports);
      else waiting.push([message, ports]);
      break;
    case 'show':
      if (engine) engine.postMessage(message);
      else waiting.push([message, ports]);
      break;
    case 'again':
      engine?.postMessage(message);
      break;
    case 'window':
      ours.add(message.lock);
      if (!isWatching) void watch();
      isWatching = true;
      break;
    case 'problem':
      problem = message;
      tellAll(message);
      break;
    case 'engine':
      // The first one is no news. Later, what the pages have leads to the engine before this one.
      if (controller && controller !== window) break;
      if (hadEngine) tellAll(message);
      hadEngine = true;
      engine = window;
      problem = undefined;
      for (const [message, ports] of waiting.splice(0)) engine.postMessage(message, ports);
      break;
    case 'reload':
      // Tell peer tabs to reload too so none of them grabs the old engine lock.
      for (const other of windows) if (other !== window) other.postMessage(message);
      break;
  }
}

function tellAll(message: Message): void {
  for (const window of windows) window.postMessage(message);
}

/** In milliseconds. */
const LOOK_EVERY = 1000;

/**
 * Tells all pages when the engine is in a page of another version, and when it is not there any more. A page takes its own
 * lock before it asks for the engine, so one of ours is known at once, however long its engine takes to start.
 */
async function watch(): Promise<never> {
  // Twice the same stranger, because the name of one of ours can still be on its way.
  for (let stranger: string | undefined; ; await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY))) {
    const { held = [] } = await navigator.locks.query();
    const owner = held.find(({ name }) => name === `engine of ${self.name}`)?.clientId;
    const names = held.filter(({ clientId }) => clientId === owner).map(({ name }) => name!);
    const own = names.find((name) => ours.has(name));
    const before = isElsewhere;
    const last = stranger;
    stranger = own || names.includes(SAVING) ? undefined : owner;
    isElsewhere = !!stranger && (stranger === last || before);
    if (isElsewhere !== before) tellAll({ type: 'elsewhere', isElsewhere });
    if (!own) continue;
    // There is nothing to look for until that page is gone.
    await navigator.locks.request(own, () => {});
    ours.delete(own);
  }
}

addEventListener('connect', (event) => {
  const [window] = (event as MessageEvent).ports as [MessagePort];
  windows.add(window);
  if (state) window.postMessage({ type: 'state', state } satisfies Message);
  if (isElsewhere) window.postMessage({ type: 'elsewhere', isElsewhere } satisfies Message);
  window.onmessage = ({ data, ports }: MessageEvent<Message>) => receive(window, data, [...ports]);
});
