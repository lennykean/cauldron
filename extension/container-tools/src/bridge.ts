// cauldron-bridge: its switch, its state in the status bar, and a notice when a container needs it.
//
// The engine knows whether it is on, so all windows and `cauldron bridge-on` see the same. See `/cauldron/v1/network`
// in docs/docker-api.md. How to start it, and which ports it opens, is in a view: desktop/src/views/bridge.

import * as vscode from 'vscode';
import { CauldronClient, type Connection, type NetworkState, type Refusal } from '@cauldron/api-client';
import { bridgeCommand, messageOf, nameOf, type BridgeAddress, type DockerStore } from '@cauldron/shared';
import { optionFor, stageOf, withOption, type Stage } from '../../../desktop/src/model/bridge.ts';
import { showError, withoutLinks } from './messages.ts';
import { randomText } from './random.ts';

/** Where the address is kept when the bridge is off, so that the same command works the next time. */
const ADDRESS = 'cauldron.bridge';
/** What the user has allowed containers to reach, as options of the program. */
const OPTIONS = 'cauldron.bridge.options';
const NO_NETWORK: Refusal['reason'] = 'noNetwork';
/** What was refused before this window opened is only worth a notice if nobody can have seen one. */
const STILL_NEWS = 60_000;

const isWindows = navigator.userAgent.includes('Windows');

/** In the status bar. The word is there because a crossed-out plug alone does not say much. */
const signs: Record<Stage, string> = {
  off: '$(debug-disconnect) cauldron-bridge off',
  waiting: '$(sync~spin) cauldron-bridge',
  stuck: '$(debug-disconnect) cauldron-bridge',
  on: '$(plug) cauldron-bridge',
};

export interface BridgeOptions {
  /** To the engine. */
  connection: Connection;
  store: DockerStore;
  /** Survives the page. */
  memory: vscode.Memento;
  /** Opens the view. If it is open already, it gets the command once more. */
  show(): void;
  /** Gives the view the command once more, if it is open. */
  refresh(): void;
}

export class Bridge implements vscode.Disposable {
  readonly #options: BridgeOptions;
  readonly #network: CauldronClient['network'];
  readonly #item = vscode.window.createStatusBarItem('cauldron.bridge', vscode.StatusBarAlignment.Left);
  readonly #closing = new AbortController();
  readonly #parts: vscode.Disposable;
  /** What the engine has said last. */
  #now: NetworkState | undefined;
  /** The engine uses the address that this window has. Another window or a command can have turned on another one. */
  #isOurs = false;
  /** What the user has heard already, and from when on they want to hear more. */
  readonly #told = new Set<string>();
  #since = Date.now() - STILL_NEWS;

  constructor(options: BridgeOptions) {
    this.#options = options;
    this.#network = new CauldronClient(options.connection).network;
    this.#item.name = 'cauldron-bridge';
    this.#item.command = 'cauldron.showBridge';
    // Container names can arrive after the network snapshot, or change without a port event.
    const unsubscribe = options.store.subscribe(() => {
      if (this.#now?.bridge?.status === 'on' && this.#now.refused.some(({ reason }) => reason === 'portInUse')) this.#status(this.#now);
    });
    this.#parts = vscode.Disposable.from(
      this.#item,
      { dispose: unsubscribe },
      vscode.commands.registerCommand('cauldron.showBridge', () => options.show()),
      vscode.commands.registerCommand('cauldron.turnOnBridge', () => this.turnOn()),
      vscode.commands.registerCommand('cauldron.turnOffBridge', () => this.turnOff()),
      vscode.window.onDidChangeWindowState(({ focused }) => focused && this.#tryAgain()),
    );
    // It ends with the engine. When there is another one, VS Code starts its extensions again.
    this.#listen().catch(() => {});
  }

  dispose(): void {
    this.#closing.abort();
    this.#parts.dispose();
  }

  /** What the user has to run. Undefined until the engine has answered. */
  get command(): string | undefined {
    // Only an engine outside of a browser has no origin, and it cannot use the bridge.
    const origin = this.#now?.origin;
    return origin ? this.#allowed.reduce(withOption, bridgeCommand(origin, this.#address, isWindows)) : undefined;
  }

  /**
   * From now on, the engine tries to reach it, also after a reload. The view says how to start it. The command keeps
   * every `option` until somebody turns it off, or else the last one would take away what the ones before it allowed.
   */
  async turnOn({ address, option }: { address?: BridgeAddress; option?: string } = {}): Promise<void> {
    if (option && !this.#allowed.includes(option)) await this.#options.memory.update(OPTIONS, [...this.#allowed, option]);
    if (address || stageOf(this.#now?.bridge) !== 'on') await this.#use(address ?? this.#address);
    this.#options.show();
  }

  async turnOff(): Promise<void> {
    const detail = 'Open connections to the internet and to published ports will break.';
    const isOn = stageOf(this.#now?.bridge) === 'on';
    if (isOn && !(await vscode.window.showWarningMessage('Turn off cauldron-bridge?', { modal: true, detail }, 'Turn Off'))) return;
    await this.#use(null);
  }

  async #listen(): Promise<void> {
    const { signal } = this.#closing;
    for await (const network of await this.#network.follow({ signal })) {
      this.#show(network);
      for (const refusal of network.refused) {
        if (refusal.reason !== 'portInUse') void this.#tell(refusal);
      }
      // The engine forgets these when the PC has a network again. The next time is news again.
      if (!network.refused.some(({ reason }) => reason === NO_NETWORK)) this.#forget(NO_NETWORK);
    }
  }

  #show(network: NetworkState): void {
    const isFirst = !this.#now;
    const [before, stage] = [stageOf(this.#now?.bridge), stageOf(network.bridge)];
    this.#now = network;
    // After a reload, the view can be there before the engine, and the command has the origin that the engine says.
    if (isFirst) this.#options.refresh();
    if (stage === 'on' && before !== 'on') {
      // Whoever turns it off again should hear what that means.
      this.#told.clear();
      this.#since = Date.now();
    }
    if (stage === 'off') {
      this.#isOurs = false;
      if (before !== 'off') void this.#options.memory.update(OPTIONS, undefined);
    }
    void vscode.commands.executeCommand('setContext', 'cauldron.bridge', stage);
    this.#status(network);
  }

  #status(network: NetworkState): void {
    const stage = stageOf(network.bridge);
    // The network drops resolved failures. Repeated attempts can report the same port more than once.
    const failed = new Map<string, Refusal>();
    if (stage === 'on') {
      for (const refusal of network.refused) {
        const { reason, container, port, protocol = 'tcp' } = refusal;
        if (reason === 'portInUse' && port !== null) failed.set(`${container} ${port} ${protocol}`, refusal);
      }
    }
    const first = failed.values().next().value;
    if (first) {
      const ports = failed.size === 1 ? `${first.port}/${first.protocol ?? 'tcp'}` : `${failed.size} ports`;
      const { containers } = this.#options.store.getSnapshot();
      const details = [...failed.values()].map(({ container, protocol, message }) => {
        const known = containers.find(({ Id }) => Id === container);
        const owner = known ? nameOf(known) : container.slice(0, 12);
        // The engine includes the port number and /udp, but omits the default /tcp.
        return `${owner}${protocol === 'udp' ? '' : ' (TCP)'} · ${message}`;
      }).join('\n');
      this.#item.text = `$(warning) cauldron-bridge · ${ports}`;
      this.#item.tooltip = details;
      this.#item.accessibilityInformation = { label: `cauldron-bridge · ${details}` };
    } else {
      this.#item.text = signs[stage];
      this.#item.tooltip = network.bridge?.message ?? 'Internet and localhost ports for containers';
      this.#item.accessibilityInformation = undefined;
    }
    this.#item.backgroundColor = first || stage === 'stuck' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.#item.show();
  }

  #forget(reason: Refusal['reason']): void {
    for (const topic of this.#told) if (topic.split(' ')[1] === reason) this.#told.delete(topic);
  }

  /** Says what a container could not reach. */
  async #tell(refusal: Refusal): Promise<void> {
    const { time, container, project, host, port, reason, blocked, message, advice } = refusal;
    const option = optionFor(refusal);
    const needsBridge = reason === 'siteRefuses' || (reason === 'bridgeOff' && (!blocked || option));
    // An app often wants to reach many places. For everything that needs the same change, one example is enough.
    const topic = needsBridge ? `${container} ${option}` : `${container} ${reason} ${blocked ? blocked.what : reason === NO_NETWORK ? '' : `${host} ${port}`}`;
    if (time < this.#since || this.#told.has(topic)) return;
    this.#told.add(topic);
    const known = this.#options.store.getSnapshot().containers.find(({ Id }) => Id === container);
    // Nobody knows the ID of one that is gone already, or that was only there for a build.
    const text = `${known ? `${nameOf(known)}: ` : ''}${message} ${advice}`;
    const button = needsBridge ? 'Turn On…' : reason === 'otherProject' ? project && 'Access…' : option && 'Allow…';
    const choice = await vscode.window.showWarningMessage(withoutLinks(text), ...(button ? [button] : []));
    if (choice === 'Access…') await vscode.commands.executeCommand('cauldron.show', { view: 'access', params: { project } });
    else if (choice) await this.turnOn({ option });
  }

  /** The one that the user has entered the last time, or the usual one with a token of our own. */
  get #address(): BridgeAddress {
    const { memory } = this.#options;
    const kept = memory.get<BridgeAddress>(ADDRESS);
    if (kept) return kept;
    const address = { token: randomText() };
    void memory.update(ADDRESS, address);
    return address;
  }

  get #allowed(): string[] {
    return this.#options.memory.get<string[]>(OPTIONS) ?? [];
  }

  async #use(address: BridgeAddress | null): Promise<void> {
    if (address) await this.#options.memory.update(ADDRESS, address);
    this.#isOurs = address !== null;
    await this.#network.useBridge(address).catch((error) => showError(messageOf(error)));
  }

  /** Whoever comes back from the terminal should not have to wait for the next try of the engine. */
  #tryAgain(): void {
    if (this.#isOurs && this.#now?.bridge?.problem === 'unreachable') void this.#use(this.#address);
  }
}
