// Opens VS Code with the container tools in a page. The Chrome extension and the web page both use this.

import { addKey, manageLogins, protectLogins } from '../logins/src/index.ts';
import type {
  AgentPreferencesAnswer,
  AgentPreferencesMutationData,
  AgentPreferencesUpdateAnswer,
  LoginTask,
} from '../../desktop/src/protocol.ts';
import { updateHomeDefaults } from '../../desktop/src/views/settings/home-defaults.ts';
import { bridgeInstaller } from '../../editor/web/bridge-installer.ts';
import { browserExtension } from '../../editor/web/browser-extension.ts';
import type { EnvironmentSettingsBridge } from '../../editor/web/environment-settings.ts';
import type { AgentPreferenceSource } from '../../editor/web/agent-preferences.ts';
import type { OpenQuestions } from '../logins/src/open-questions.ts';
import type { AgentPrograms } from '../../editor/overlay/src/vs/code/browser/chromeExtension/agent-programs.ts';
import type { WorkbenchBackupBridge } from '../../editor/overlay/src/vs/code/browser/chromeExtension/editor-backup-types.ts';
import type { TerminalPrograms } from '../../editor/overlay/src/vs/code/browser/chromeExtension/terminal-programs.ts';
import type { DiskRoom } from '../../server/free-space.ts';
import { Agents } from './agents/index.ts';
import type { AgentChanges } from '../../editor/overlay/src/vs/code/browser/chromeExtension/agent-programs.ts';
import type { EditorAddress } from './agents/editor-access.ts';
import { openDoors, type Doors } from './door/page.ts';
import { FROM_DESKTOP } from '../from-desktop/names.ts';
import type { Clients, Place, Surroundings, Wanted } from './place.ts';
import { Programs } from './ready/programs.ts';
import { Terminals } from './terminals/index.ts';
import type { WorkPlace } from '../shared/src/ending.ts';
import { askForUnsaved } from './unsaved.ts';
import { markPortClaimed, syncClaimedPorts, type ClaimedPorts } from './src/port-policy.ts';

/** From editor/page/open-editor.ts. It is loaded when it is needed, from where the editor was built to. */
interface OpenEditorModule {
  openEditor(options: {
    location: string;
    extensions: Promise<{ id: string; location: string; connect?(): MessagePort }[]>;
    folder?: Promise<{ uri: string; id?: string; name?: string; where?: string; home?: string } | undefined>;
    title?: Promise<string | undefined>;
    workspace?: Promise<string>;
    home?: { container: string; view: string; title: string; icon: string };
    terminals?: Promise<TerminalPrograms>;
    agents?: Promise<AgentPrograms | undefined>;
    commands?: { id: string; run(...args: unknown[]): unknown }[];
    settings?: Record<string, unknown>;
    webviews?: string;
    publicAddress?(address: string): string | null;
    ownerOfPage?(address: string): Promise<'cauldron' | 'project' | 'other'>;
    ownerOfViews?(): Promise<string | undefined>;
    containerStillRuns?(): Promise<boolean>;
    startupBackupRecovery?: ContainerEditorOptions['startupBackupRecovery'];
    name?: string;
    place?: { tooltip: string; command: string };
    storage?: Record<string, string>;
    openDoors?(): Doors;
    onlyBuiltIn?: Promise<boolean>;
  }): Promise<Workbench>;
}

export interface Workbench {
  commands: { executeCommand(id: string, ...args: unknown[]): Promise<unknown> };
  window: { showInformationMessage(message: string, ...answers: string[]): Promise<string | undefined> };
  getEditorBackups?(): WorkbenchBackupBridge;
  renamePlace?(name: string): void;
}

/** What the container tools need to know about the page that they are in. */
export interface PageFacts {
  /** cauldron-bridge has to be told which page may use it. */
  origin: string;
  /** The origin of the page, if it shows published ports through service workers: see preview/host.ts. Null if the browser cannot reach them. */
  previewHome?: string | null;
  /** Whether the browser asks before the page closes while containers are running, because it would stop them. */
  confirmClose: boolean;
  /** If the engine broke and has started again: what it said. */
  whyBroken?: string;
  /** The browser has deleted everything since the last visit. */
  wasDeleted?: boolean;
  /** Behind the port is not the engine, but a real Docker and the development proxy. */
  usesProxy: boolean;
  /** The page can checkpoint and resume the entire engine. */
  canSuspend: boolean;
  /** The container that this window works in. Without one, it is on Cauldron itself. */
  place?: Place;
  /** The container of this window does not run. It only shows its page, and has no `place`. */
  off?: Place;
  /** See terminals/addresses.ts. */
  terminalKey: string;
  /** Why the window is not where its address says. */
  whyLost?: string;
  /** What somebody wants to see in Cauldron's own window: see `Wanted`. */
  files?: string;
}

export interface ContainerEditorOptions {
  /** The address of the built editor, with a slash at the end. */
  editor: string;
  /** The address of the folder from `buildExtensions` in ../build.ts, with a slash at the end. */
  extensions: string;
  /** Where webviews run, if they can have an origin of their own. See `EditorOptions` in editor/page/open-editor.ts. */
  webviews?: string;
  /** The container that this window works in. Nobody can work in one that is off, so the window only shows its page then. */
  place?: Promise<Place | undefined>;
  /** Called each time that the container tools start. */
  about(): Omit<PageFacts, 'origin' | 'place' | 'off' | 'terminalKey' | 'usesProxy' | 'canSuspend'>;
  usesProxy: boolean;
  /** Where the browser finds a server that programs know as `http://localhost:8080`. Null if it is nowhere else. */
  publicAddress?(address: string): string | null;
  /** Whether the container of this window still runs. If it does not, nobody has to start the extensions again. */
  containerStillRuns?(): Promise<boolean>;
  /** Whose page this is. An installed extension opens only those of the project without a question. */
  ownerOfPage?(address: string): Promise<'cauldron' | 'project' | 'other'>;
  /** After all files are gone: whether somebody has deleted them in the browser's settings, and not the browser on its own. */
  wasDeletedByPerson?(): boolean;
  /** Whether this PC's disk is almost full, if anybody knows. */
  roomOnDisk?(): Promise<DiskRoom | null>;
  /** 12 digits that stand for the project of this window. */
  ownerOfViews?(): Promise<string | undefined>;
  /** The page's own way to the engine. */
  clients(): Clients;
  /** Says what is in the container of this window, as soon as it runs. */
  look(): Promise<Surroundings>;
  /** The same, with what the person's shell adds: see `withLogin` in place.ts. */
  enter(): Promise<Surroundings>;
  /** Shows another place: in this window, or with `apart` in one of its own. Without a container, it is Cauldron itself. */
  go(wanted: Wanted, options?: { apart?: boolean }): unknown;
  /** What Cauldron asks in this window right now. */
  questions?: OpenQuestions;
  /** Returns a new port to the engine. It speaks the messages of docs/docker-api.md. The last one for the same use ends. */
  connect(use?: 'files' | 'doors'): MessagePort;
  /** Reports activation and the first Project tab until the workbench is ready to show. */
  onToolsReady?(exclude: readonly string[], project: boolean): Promise<void>;
  environmentSettings?: EnvironmentSettingsBridge;
  /** Present only when the engine supports restoring a full checkpoint. */
  suspend?(): Promise<void>;
  /** Restore drafts before Hot Exit reads them. The backup bridge stays private to the page. */
  startupBackupRecovery?: {
    run(bridge: WorkbenchBackupBridge, workspaceId: string | undefined): Promise<void>;
    onFailure?(error: unknown, workspaceId: string | undefined): void;
  };
  /** Live EventTarget source of per-environment Agent harness and saved-command preferences. */
  agentPreferences?: AgentPreferenceSource;
  /** Reads and updates per-environment Agent preferences in the authoritative OPFS store. */
  agentPreferencesBridge?: {
    read(): Promise<AgentPreferencesAnswer>;
    update(mutation: AgentPreferencesMutationData): Promise<AgentPreferencesUpdateAnswer>;
  };
  /** Called with another address of the development proxy, or without one to go back to the engine. */
  useProxy(address?: string): unknown;
}

// Rebuilding a project replaces its container. Renaming a plain container keeps
// its ID, and the next owner of its old name must never open its drafts.
function workspaceOf(place: Place): string {
  if (place.isEnvironment) return place.isOff ? `off/${place.name}` : `environment-${place.name}`;
  if (!place.container) throw new Error('Missing container ID.');
  // A legacy container-<name> can include any ID. Keep the namespaces disjoint.
  return place.isOff ? `off/plain/${place.container}` : `plain-container-${place.container}`;
}

export async function openContainerEditor({ editor, extensions, webviews, place: found = Promise.resolve(undefined), about, usesProxy, publicAddress, ownerOfPage, ownerOfViews, containerStillRuns, wasDeletedByPerson, roomOnDisk, clients, look, enter, go, questions, connect, onToolsReady, environmentSettings, suspend, startupBackupRecovery, agentPreferences, agentPreferencesBridge, useProxy }: ContainerEditorOptions): Promise<Workbench> {
  const suspendEngine = usesProxy ? undefined : suspend;
  const place = found.then((place) => (place?.isOff ? undefined : place));
  const off = found.then((place) => (place?.isOff ? place : undefined));
  // They need the engine's own terminals, and a project to work on.
  let workbench: Workbench | undefined;
  const runCommand = (id: string, ...args: unknown[]) => workbench?.commands.executeCommand(id, ...args);
  const agents: Promise<Agents | undefined> = place.then((place) =>
    place && !usesProxy
      ? new Agents({
          clients,
          place,
          enter,
          questions,
          agentPreferences,
          loadPreferences: agentPreferences && agentPreferencesBridge ? () => agentPreferencesBridge.read() : undefined,
          open: go,
          onWarning: (message) => void workbench?.window.showInformationMessage(message),
          onPrompt: (session, timeoutMs) => runCommand('_cauldron.agentChanges.snapshot', session, timeoutMs),
          onState: (session, state) => runCommand('_cauldron.agentChanges.state', session, state),
          onForget: (session) => runCommand('_cauldron.agentChanges.forget', session),
          onPrune: (liveSessions) => runCommand('_cauldron.agentChanges.prune', liveSessions),
          onReview: (session) => runCommand('_cauldron.agentChanges.review', session),
        })
      : undefined,
  );
  const terminals: Promise<Terminals> = Promise.all([found, agents]).then(([place, agents]) => new Terminals({ clients, place, look, enter, usesProxy, agents }));
  let told: string | undefined;
  /** The container that has the programs, or gets them. A rebuild makes another one. */
  let prepared: { container: string; done: Promise<void> } | undefined;
  function prepare({ container, env }: Surroundings): Promise<void> {
    if (prepared?.container !== container) {
      // Without them, extensions do what they do on every computer.
      const done = new Programs(clients().cauldron, (name) => loadFile(`${extensions}languages/${name}`)).prepare(container, env.PATH!);
      prepared = { container, done: done.catch((error) => console.warn('Programs for extensions:', error)) };
    }
    return prepared.done;
  }
  const { openEditor }: OpenEditorModule = await import(/* @vite-ignore */ `${editor}open-editor.js`);
  const opened = await openEditor({
    name: 'Cauldron',
    location: editor,
    webviews,
    publicAddress,
    ownerOfPage,
    ownerOfViews,
    containerStillRuns,
    startupBackupRecovery: usesProxy ? undefined : startupBackupRecovery,
    // Without the others, there is nothing that could want something of a container that is off.
    extensions: Promise.all([place, off]).then(([place, off]) => [
      { id: 'cauldron.container-tools', location: `${extensions}container-tools`, connect: () => connect() },
      ...(off ? [] : [
        { id: 'vscode.git', location: `${extensions}git` },
        // VS Code's own version for browsers does not see the whole container.
        ...(place ? [{ id: 'vscode.typescript-language-features', location: `${extensions}container-tools/typescript`, connect: () => givePorts(() => connect('files')) }] : []),
        ...(place ? FROM_DESKTOP.map((name) => ({ id: `vscode.${name}`, location: `${extensions}from-desktop/${name}` })) : []),
        { id: 'cauldron.debugging', location: `${extensions}debugging` },
        { id: 'ms-vscode.js-debug', location: `${extensions}js-debug` },
        { id: 'cauldron.languages', location: `${extensions}languages` },
      ]),
    ]),
    title: off.then((off) => off?.name),
    // The same address as in the container, so that everything that programs there print and send fits.
    folder: place.then((place) => place && {
      uri: fileAddress(place.folder),
      id: workspaceOf(place),
      name: place.name,
      where: place.isEnvironment ? `in ${place.containerName}` : 'container',
      home: fileAddress(place.home),
    }),
    workspace: off.then((off) => (off ? workspaceOf(off) : 'Cauldron')),
    place: { tooltip: 'Open another container in this window', command: 'cauldron.openEnvironment' },
    home: { container: 'cauldron', view: 'cauldron.containers', title: 'Containers', icon: `${extensions}container-tools/cauldron.svg` },
    terminals,
    agents,
    openDoors: () => openDoors({
      connect: () => connect('doors'),
      async enter() {
        const here = await place;
        if (!here) throw new Error('This window has no environment');
        const around = await enter();
        if (here.isEnvironment) await prepare(around);
        return { folder: here.folder, ...around };
      },
    }),
    // Cauldron's own files can be open there, with passwords in them. And one that is off has nothing to work with.
    onlyBuiltIn: place.then((place) => !place),
    commands: [
      { id: '_cauldron.useProxy', run: (address: unknown) => useProxy(typeof address === 'string' ? address : undefined) },
      {
        id: '_cauldron.about',
        run: async (): Promise<PageFacts> => ({ ...about(), usesProxy, canSuspend: !!suspendEngine, place: await place, off: await off, terminalKey: (await terminals).key, origin: location.origin }),
      },
      ...(suspendEngine ? [{ id: '_cauldron.suspend', run: () => suspendEngine() }] : []),
      {
        id: '_cauldron.enter',
        run: async (): Promise<Surroundings> => {
          const around = await enter();
          // The extensions can start again, and nobody wants to hear it twice.
          const isKnown = around.noLogin === told;
          told = around.noLogin;
          return isKnown ? { ...around, noLogin: undefined } : around;
        },
      },
      { id: '_cauldron.openFilePage', run: openFilePage },
      { id: '_cauldron.wasDeletedByPerson', run: () => wasDeletedByPerson?.() ?? true },
      { id: '_cauldron.roomOnDisk', run: async () => (await roomOnDisk?.().catch(() => null)) ?? null },
      { id: '_cauldron.unsaved', run: (place, save) => askForUnsaved(place as WorkPlace, save === true) },
      { id: '_cauldron.browserExtension', run: browserExtension },
      { id: '_cauldron.bridgeInstaller', run: bridgeInstaller },
      { id: '_cauldron.updateHomeDefaults', run: (change) => updateHomeDefaults(clients().cauldron, change) },
      { id: '_cauldron.readEnvironmentSettings', run: () => environmentSettings?.read() ?? { saveEverything: false } },
      { id: '_cauldron.updateEnvironmentSettings', run: (patch) => environmentSettings?.update(patch) },
      { id: '_cauldron.readAgentPreferences', run: async () => (agentPreferencesBridge ? await agentPreferencesBridge.read() : undefined) },
      {
        id: '_cauldron.updateAgentPreferences',
        run: async (mutation) =>
          agentPreferencesBridge ? await agentPreferencesBridge.update(mutation as AgentPreferencesMutationData) : undefined,
      },
      { id: '_cauldron.claim', run: (what) => claim(String(what)) },
      { id: '_cauldron.syncPortNotices', run: (scope, active) => syncPortNotices(String(scope), Array.isArray(active) ? active.map(String) : []) },
      { id: '_cauldron.beginPortNotice', run: (scope, key) => beginPortNotice(String(scope), String(key)) },
      { id: '_cauldron.finishPortNotice', run: (scope, key, settled, token) => finishPortNotice(String(scope), String(key), settled === true, typeof token === 'string' ? token : undefined) },
      { id: '_cauldron.unclaimPortNotice', run: (scope, key, token) => unclaimPortNotice(String(scope), String(key), String(token)) },
      { id: '_cauldron.prepareRun', run: async (text) => (await terminals).starts.prepare(String(text)) },
      { id: '_cauldron.runResult', run: async (id, opened) => (await terminals).starts.result(String(id), opened === true) },
      // The password and the key stay in the page: no extension gets to see them.
      { id: '_cauldron.protectLogins', run: () => protectLogins(clients().cauldron) },
      { id: '_cauldron.addSshKey', run: () => addKey(clients().cauldron) },
      { id: '_cauldron.manageLogins', run: (task) => manageLogins(clients().cauldron, task as LoginTask) },
      { id: '_cauldron.go', run: (wanted, options) => go(wanted as Wanted, options as { apart?: boolean }) },
      {
        id: '_cauldron.offerEditor',
        run: async (address) => {
          const editor = address as EditorAddress | undefined;
          (await agents)?.offerEditor(editor);
          (await terminals).offerEditor(editor?.socket);
        },
      },
      { id: '_cauldron.editorSocket', run: async () => (await terminals).socket() },
      { id: '_cauldron.agentChangesUpdate', run: async (session, changes) => (await agents)?.setChanges(String(session), changes as Omit<AgentChanges, 'sharedProject'> | undefined) },
      { id: '_cauldron.offerTerminals', run: async (containers) => (await terminals).offer(containers as Parameters<Terminals['offer']>[0]) },
      { id: '_cauldron.toolsReady', run: (exclude, project) => onToolsReady?.(Array.isArray(exclude) ? exclude.map(String) : [], project === true) },
    ],
    settings: {
      // Only ask "Leave site?" while containers are running (managed by `_editor.confirmBeforeClose`).
      'window.confirmBeforeClose': 'never',
      // As on a desktop: half a word must not reach a program that runs, and formatting needs a moment that somebody chooses.
      'files.autoSave': 'off',
      // Whoever presses "Commit" next to such a message has decided, and is not asked whether to save it.
      '[git-commit]': { 'files.autoSave': 'afterDelay' },
      '[git-rebase]': { 'files.autoSave': 'afterDelay' },
      'typescript.tsserver.web.typeAcquisition.enabled': false,
      // VS Code's TypeScript for browsers does not find most packages, and would underline correct code.
      'typescript.tsserver.web.projectWideIntellisense.enabled': false,
      'json.schemaDownload.enable': false,
      // Chrome takes the connection for a slow one while the PC is busy, and the editor would warn about it.
      'network.meteredConnection': 'off',
      // Next to the app, the code needs the room.
      'editor.minimap.enabled': false,
    },
    // There are no accounts, no remote computers and no Copilot. A right-click on the bar brings the icons back.
    storage: {
      'workbench.activity.showAccounts': 'false',
      'workbench.statusbar.hidden': JSON.stringify(['chat.statusBarEntry', 'status.workbench.keyboardLayout']),
    },
  });
  workbench = opened;
  return opened;
}

async function loadFile(address: string): Promise<Uint8Array> {
  const response = await fetch(address);
  if (!response.ok) throw new Error(`${response.status} ${address}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Whether no window has this yet. It belongs to this one until its page is gone. */
const claim = (what: string): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const hold = (lock: Lock | null) => {
      resolve(!!lock);
      return lock ? new Promise<never>(() => {}) : undefined;
    };
    navigator.locks.request(what, { ifAvailable: true }, hold).catch(reject);
  });

/** In-memory fallback per project scope when `localStorage` is unavailable or writes fail. */
const memoryPortNotices = new Map<string, ClaimedPorts>();
/** Scopes where a storage write failed so newer in-memory state reconciles against stale reads. */
const storageWriteFailed = new Set<string>();
/** Storage snapshot captured when writes started failing, separating stale persisted entries from other windows' newer writes. */
const failedStorageBaseline = new Map<string, ClaimedPorts>();
/** Web Lock release callbacks for probes currently running in this window; closing the tab auto-releases them. */
const heldPortLocks = new Map<string, () => void>();

function parseClaimedPorts(raw: string | null): ClaimedPorts | undefined {
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (Array.isArray(parsed)) {
    const legacy: ClaimedPorts = {};
    for (const item of parsed) {
      if (typeof item === 'string') legacy[item] = null;
    }
    return legacy;
  }
  if (parsed && typeof parsed === 'object') {
    const result: ClaimedPorts = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === null || (typeof value === 'string' && value.length > 0) || (typeof value === 'number' && Number.isFinite(value))) {
        result[key] = value;
      }
    }
    return result;
  }
  return {};
}

function isSettledOpen(known: Readonly<ClaimedPorts>, key: string): boolean {
  if (!Object.hasOwn(known, key)) return false;
  const entry = known[key];
  return entry === null || typeof entry === 'string';
}

function reconcileClaimedPorts(
  stored: Readonly<ClaimedPorts>,
  baseline: Readonly<ClaimedPorts>,
  mem: Readonly<ClaimedPorts>,
): ClaimedPorts {
  const result: ClaimedPorts = {};
  const keys = new Set([...Object.keys(stored), ...Object.keys(baseline), ...Object.keys(mem)]);
  for (const key of keys) {
    const hasStored = Object.hasOwn(stored, key);
    const hasBaseline = Object.hasOwn(baseline, key);
    const storedChanged = hasStored !== hasBaseline || (hasStored && stored[key] !== baseline[key]);
    if (storedChanged) {
      if (hasStored) result[key] = stored[key]!;
      else if (Object.hasOwn(mem, key) && (!hasBaseline || mem[key] !== baseline[key])) result[key] = mem[key]!;
    } else if (Object.hasOwn(mem, key)) {
      result[key] = mem[key]!;
    }
  }
  return result;
}

function readClaimedPorts(scope: string): ClaimedPorts {
  const storageKey = `cauldron.portNotices:${scope}`;
  const mem = memoryPortNotices.get(scope);
  try {
    const stored = parseClaimedPorts(localStorage.getItem(storageKey));
    if (stored) {
      return storageWriteFailed.has(scope)
        ? reconcileClaimedPorts(stored, failedStorageBaseline.get(scope) ?? {}, mem ?? {})
        : stored;
    }
  } catch {
    // Use the in-memory map for this page if localStorage is unavailable.
  }
  return mem ?? {};
}

function writeClaimedPorts(scope: string, next: ClaimedPorts): void {
  const storageKey = `cauldron.portNotices:${scope}`;
  if (Object.keys(next).length === 0) memoryPortNotices.delete(scope);
  else memoryPortNotices.set(scope, next);
  try {
    if (Object.keys(next).length === 0) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, JSON.stringify(next));
    storageWriteFailed.delete(scope);
    failedStorageBaseline.delete(scope);
  } catch {
    // Capture the storage snapshot that failed to update so unchanged stale entries don't override
    // local deletions/expirations while newer writes from other windows still take precedence.
    if (!storageWriteFailed.has(scope)) {
      let baseline: ClaimedPorts = {};
      try {
        baseline = parseClaimedPorts(localStorage.getItem(storageKey)) ?? {};
      } catch {}
      failedStorageBaseline.set(scope, baseline);
    }
    storageWriteFailed.add(scope);
  }
}

/**
 * Syncs settled `${container}/${port}` keys (updating 30 s grace timestamps) and returns active keys that
 * have not yet been settled, without marking in-flight probes as settled.
 */
function syncPortNotices(scope: string, activeKeys: readonly string[]): string[] {
  const { next, pending } = syncClaimedPorts(readClaimedPorts(scope), activeKeys, Date.now());
  writeClaimedPorts(scope, next);
  return pending;
}

/**
 * Serializes probing for `(scope, key)` across open windows using a Web Lock. If another window already
 * settled the port while we waited, returns `false`. If the probing window closes or reloads mid-probe,
 * the browser releases its Web Lock automatically so a surviving or replacement window takes over.
 */
function beginPortNotice(scope: string, key: string): Promise<boolean> {
  const lockKey = `${scope}\0${key}`;
  if (heldPortLocks.has(lockKey)) return Promise.resolve(false);
  if (typeof navigator === 'undefined' || !navigator.locks) {
    return Promise.resolve(!isSettledOpen(readClaimedPorts(scope), key));
  }
  return new Promise((resolve) => {
    void navigator.locks
      .request(`cauldron-port-probe:${scope}:${key}`, () => {
        if (isSettledOpen(readClaimedPorts(scope), key)) {
          resolve(false);
          return;
        }
        return new Promise<void>((release) => {
          heldPortLocks.set(lockKey, release);
          resolve(true);
        });
      })
      .catch(() => resolve(true));
  });
}

/** Records a port as settled (if `settled` is true) and releases this window's in-flight probe lock. */
function finishPortNotice(scope: string, key: string, settled: boolean, token?: string): void {
  const lockKey = `${scope}\0${key}`;
  if (settled) {
    writeClaimedPorts(scope, markPortClaimed(readClaimedPorts(scope), key, token));
  }
  const release = heldPortLocks.get(lockKey);
  if (release) {
    heldPortLocks.delete(lockKey);
    release();
  }
}

/**
 * Reverses a settled claim only if the current shared record for `(scope, key)` still carries `token`,
 * so a deferred rejection from an older notice dispatch in any window can never clear a newer delivery.
 */
function unclaimPortNotice(scope: string, key: string, token: string): void {
  if (!token) return;
  if (storageWriteFailed.has(scope)) {
    const mem = memoryPortNotices.get(scope);
    if (mem && Object.hasOwn(mem, key) && mem[key] === token) {
      const nextMem: ClaimedPorts = { ...mem };
      delete nextMem[key];
      if (Object.keys(nextMem).length === 0) memoryPortNotices.delete(scope);
      else memoryPortNotices.set(scope, nextMem);
    }
    // Only touch localStorage if it also still carries this exact token, so recovering storage never clobbers another window's newer delivery.
    const storageKey = `cauldron.portNotices:${scope}`;
    try {
      const stored = parseClaimedPorts(localStorage.getItem(storageKey));
      if (stored && Object.hasOwn(stored, key) && stored[key] === token) {
        const nextStored: ClaimedPorts = { ...stored };
        delete nextStored[key];
        if (Object.keys(nextStored).length === 0) localStorage.removeItem(storageKey);
        else localStorage.setItem(storageKey, JSON.stringify(nextStored));
        const base = failedStorageBaseline.get(scope);
        if (base && Object.hasOwn(base, key)) {
          const nextBase: ClaimedPorts = { ...base };
          delete nextBase[key];
          failedStorageBaseline.set(scope, nextBase);
        }
      }
    } catch {
      // Storage is still unavailable; memoryPortNotices already removed the failed dispatch.
    }
    return;
  }
  const current = readClaimedPorts(scope);
  if (!Object.hasOwn(current, key) || current[key] !== token) return;
  const next: ClaimedPorts = { ...current };
  delete next[key];
  writeClaimedPorts(scope, next);
}

/**
 * Answers each message with a new port to the engine. An extension only gets the messages of its own port, and not the
 * port itself. So it could not give that one to a worker.
 */
function givePorts(connect: () => MessagePort): MessagePort {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    const port = connect();
    port1.postMessage(port, [port]);
  };
  return port2;
}

const fileAddress = (path: string) => `file://${path.split('/').map(encodeURIComponent).join('/')}`;

/** Leaves Cauldron, because nothing may run while its files are copied. See editor/web/everything.ts. */
function openFilePage(): void {
  // A project can be in a frame. In the extension, the engine goes on without this page, so the next one has to stop it.
  window.top!.location.assign(new URL('everything.html#stop', location.href));
}
