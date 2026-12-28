// The engine, and every page's way to it.
//
// Only one page at a time can have the engine, because it holds everything that is stored. The others get ports
// to it through windows.ts, and show the same containers.
//
// - On a web page, that is the window that came first. When it closes, the containers stop, and the next window
//   starts the engine again.
// - In the Chrome extension, it is an offscreen page. Chrome keeps it when the editor and the panel are closed.

import { Cauldron, type CauldronOptions, type CauldronEvents } from '../../core/web/cauldron.ts';
import { appear } from '../../core/web/presence.ts';
import type { OpenPort } from '../../machine/src/machine.ts';
import { PreviewHost } from '../../preview/host.ts';
import { canOpenEditor } from './editor-recovery.ts';
import { ENGINE } from './everything-coming.ts';
import { currentBuild } from './version.ts';
import { staticSite } from './static.ts';
import { SuspendController } from './suspend-controller.ts';
import type { Message, WindowState } from './windows.ts';
import windowsUrl from './windows.ts?worker&url';

/** `folder` has everything that the engine stores. Pages with the same folder find each other. */
export type EngineOptions = CauldronOptions & { folder: string };

/**
 * Each preview costs a hidden frame. Tests, debuggers and logins do not need one, and they get their ports from Linux. If
 * somebody wants to see such a port after all, `show` says so.
 */
const isWorthAPreview = ({ openedBy, hostPort }: OpenPort) => openedBy !== 'program' || hostPort < 32768;

export interface EngineEvents {
  /**
   * There is another engine, and the ports lead nowhere now. Either the page with the old one is gone, or the
   * old one broke. Then `reason` has what it said.
   */
  onNewEngine(reason?: string): void;
  /** There is no engine any more. `text` says why. */
  onProblem(text: string): void;
  onState?(state: WindowState): void;
  /** Whether a page of another version of Cauldron has the engine. As soon as it is gone, this version starts its own. */
  onElsewhere?(isElsewhere: boolean): void;
  /** Retires controls for the old engine while preserving unsaved work and its unload prompt. */
  beforeRecovery?(): void;
  /** Disables beforeunload prompts before reloading alongside the engine tab. */
  beforeReload?(): Promise<void> | void;
}

/** Includes the build number in the worker address so two builds never share a worker even when windows.ts did not change. */
function windowsOf(folder: string): MessagePort {
  const url = new URL(windowsUrl, location.href);
  const build = currentBuild();
  if (build) url.searchParams.set('build', build);
  return new SharedWorker(url, { type: 'module', name: folder }).port;
}

/** The way to the engine, wherever it runs. */
export class EngineLink {
  readonly #windows: MessagePort;
  readonly #beforeReload?: () => Promise<void> | void;
  readonly #leaves = new Map<string, Promise<() => void>>();
  /** What this page wants to see. An engine that starts later does not know it. */
  readonly #shown = new Set<number>();

  constructor(folder: string, events: EngineEvents) {
    this.#beforeReload = events.beforeReload;
    this.#windows = windowsOf(folder);
    this.#windows.onmessage = ({ data }: MessageEvent<Message>) => {
      if (data.type === 'engine') {
        for (const port of this.#shown) this.#askToShow(port);
        events.onNewEngine(data.reason);
      } else if (data.type === 'problem') events.onProblem(data.text);
      else if (data.type === 'state') events.onState?.(data.state);
      else if (data.type === 'elsewhere') events.onElsewhere?.(data.isElsewhere);
      else if (data.type === 'reload') this.onReload();
    };
  }

  suspend(): Promise<void> {
    const { port1, port2 } = new MessageChannel();
    return new Promise((resolve, reject) => {
      port1.onmessage = ({ data }) => {
        port1.close();
        if (data) reject(new Error(data));
        else resolve();
      };
      this.#windows.postMessage({ type: 'suspend' } satisfies Message, [port2]);
    });
  }

  resume(actionId: string): void {
    this.#windows.postMessage({ type: 'resume', actionId } satisfies Message);
  }

  /** Tells peer tabs of this build to reload so none of them grabs the old engine lock. */
  reloadPeers(): void {
    this.#windows.postMessage({ type: 'reload' } satisfies Message);
  }

  protected beforeReload(): Promise<void> {
    return Promise.resolve(this.#beforeReload?.()).catch(() => {});
  }

  protected onReload(): void {}

  /** Says which lock this page has, before it asks for the engine: see `watch` in windows.ts. */
  protected introduce(lock: string): void {
    this.#windows.postMessage({ type: 'window', lock } satisfies Message);
  }

  /**
   * Returns a new port at once, and ends the last one that was for the same. What is sent to it waits until the
   * engine is there. It speaks the messages of docs/docker-api.md. Never pass on `canAnswer` for somebody else, such as
   * a frame or an extension: whatever has it can take all logins.
   */
  connect(use = 'tools', { canAnswer = false } = {}): MessagePort {
    const name = `page-${crypto.randomUUID()}`;
    const { port1, port2 } = new MessageChannel();
    this.disconnect(use);
    const leave = appear(name, 'client');
    this.#leaves.set(use, leave);
    void leave.then(() => this.#windows.postMessage({ type: 'connect', name, canAnswer } satisfies Message, [port1]));
    return port2;
  }

  /** Gives this port a preview, now or as soon as something listens there. Most have one without this. */
  show(port: number): void {
    if (this.#shown.has(port)) return;
    this.#shown.add(port);
    this.#askToShow(port);
  }

  #askToShow(port: number): void {
    this.#windows.postMessage({ type: 'show', port } satisfies Message);
  }

  /** Ends the requests that are still running. */
  disconnect(use = 'tools'): void {
    void this.#leaves.get(use)?.then((leave) => leave());
    this.#leaves.delete(use);
  }

  /** Whether the containers stop when this window closes. */
  get isHere(): boolean {
    return false;
  }

  /** Tries again after a problem. If that works, `onNewEngine` comes. */
  startAgain(): void {
    this.#windows.postMessage({ type: 'again' } satisfies Message);
  }
}

// A preview's service worker reaches only the current engine through its host frames.
function openSession(options: EngineOptions & CauldronEvents) {
  let open: readonly OpenPort[] = [];
  const wanted = new Set<number>();
  const showPreviews = () => {
    for (const port of open) if (isWorthAPreview(port) || wanted.has(port.hostPort)) void previews?.open(port.hostPort);
  };
  const cauldron = Cauldron.open({
    ...options,
    onOpenPorts(ports) {
      open = ports;
      showPreviews();
    },
  });
  const previews = !staticSite && location.protocol.startsWith('http')
    ? new PreviewHost({ connect: (channel, place) => void cauldron.servePreview(channel, place).catch(() => {}) })
    : undefined;
  return {
    cauldron,
    close: () => previews?.close(),
    receive({ data, ports: [port] }: MessageEvent<Message>) {
      if (data.type === 'connect') cauldron.accept(data.name, port!, { canAnswer: data.canAnswer }).catch(() => {});
      else if (data.type === 'show') {
        wanted.add(data.port);
        showPreviews();
      }
    },
  };
}

export type EngineSession = ReturnType<typeof openSession>;

/** Runs the engine in this page while it holds the folder's window lock. */
export class EngineHost {
  readonly #options: EngineOptions;
  readonly #windows: MessagePort;

  constructor(options: EngineOptions) {
    this.#options = options;
    this.#windows = windowsOf(options.folder);
    if (options.parts === 'machine') new SuspendController(options, this.#windows, openSession);
    else this.#start();
  }

  /** Stand-ins keep their ordinary startup path and have no durable checkpoints. */
  #start(reason?: string): void {
    const started = performance.now();
    const giveUp = (text: string) => {
      this.#windows.onmessage = ({ data }: MessageEvent<Message>) => data.type === 'again' && this.#start();
      this.#windows.postMessage({ type: 'problem', text } satisfies Message);
    };
    const session = openSession({
      ...this.#options,
      onBroken: ({ message }) => {
        session.close();
        if (reason && performance.now() - started < 60_000) giveUp(`Cauldron broke twice: ${message}`);
        else this.#start(message);
      },
    });
    session.cauldron.ready.catch(({ message }: Error) => giveUp(`Cauldron cannot start: ${message}`));
    this.#windows.onmessage = session.receive;
    this.#windows.postMessage({ type: 'engine', reason } satisfies Message);
  }
}

/** For a web page: the engine is in one of its windows, perhaps in this one. */
export class WindowEngine extends EngineLink {
  #isHere = false;
  #isReloading = false;

  constructor(options: EngineOptions, events: EngineEvents) {
    super(options.folder, events);
    const own = `window ${crypto.randomUUID()}`;
    const forever = new Promise<never>(() => {});
    void navigator.locks.request(own, () => {
      this.introduce(own);
      // Chrome gives the lock to the next window when this one is gone, for whatever reason.
      const name = `engine of ${options.folder}`;
      void navigator.locks.request(name, async () => {
        // A backup tab may have replaced only part of the disk while this window was queued.
        if (name === ENGINE && !(await canOpenEditor({ beforeRecovery: events.beforeRecovery }))) return;
        if (this.#isReloading) return;
        this.#isHere = true;
        new EngineHost(options);
        return forever;
      });
      return forever;
    });
  }

  override get isHere(): boolean {
    return this.#isHere;
  }

  protected override onReload(): void {
    if (this.#isReloading) return;
    this.#isReloading = true;
    void this.beforeReload().finally(() => top!.location.reload());
  }
}
