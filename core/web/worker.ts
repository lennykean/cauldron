/** The worker that the engine runs in. See cauldron.ts for the other side. */

import { platform } from '#platform';
import type { Farewell } from '../../machine/src/farewell.ts';
import type { BridgeAddress, BridgeState, Machine, OpenPort, PreviewPlace, Refusal } from '../../machine/src/machine.ts';
import { collectMemories, patiently } from '../../machine/src/patience.ts';
import type { ImageStoreHost, RuntimeHost } from '../../machine/src/types.ts';
import init, { WebEngine } from '../dist/web/wci_core_web.js';
import { bindEngineBuild, compileEngine } from './engine-build.ts';
import { findOwnBridge, Network } from './network.ts';
import { connect } from './remote.ts';
import { isLiveOutcome, startupOutcome } from './startup.ts';
import { Vault } from './vault.ts';

/** Where the engine gets its machine and its images from. */
export type Parts =
  /** Imitations that only exist in memory. See stand-ins.ts. */
  | 'stand-ins'
  /** The real ones, in workers of their own. See machine.ts. */
  | 'machine'
  /** Objects in other threads, behind `serve` from remote.ts. */
  | { runtime: MessagePort; images: MessagePort };

export type StartMode = 'fresh' | 'resume';

export interface SavedCheckpoint {
  generation: number;
  savedAt: number;
  size: number;
  pause: number;
  cpuTime: number;
  cleanupError?: string;
}

export interface EditorBackupCopy {
  viewId?: string;
  id: string;
  revision: number;
  untitled: boolean;
  backupKey?: string;
  sha256?: string;
  byteLength?: number;
}

export interface EditorBackupView {
  viewId: string;
  requestId: string;
  copies: EditorBackupCopy[];
}

export interface EditorBackupManifest {
  barrierRequestId: string;
  capturedAt: number;
  views: EditorBackupView[];
  restorable?: EditorBackupCopy[];
}

export type CheckpointOutcome =
  | { kind: 'fresh-cold' }
  | { kind: 'fresh-no-checkpoint'; reason: string }
  | { kind: 'resumed'; generation: number; savedAt: number; pause: number; lostRuns: number[]; editorBackups?: EditorBackupManifest }
  | { kind: 'conflict-disk-newer'; generation: number; savedAt: number; reason: string }
  | { kind: 'incompatible'; generation: number; reason: string }
  | { kind: 'failed'; reason: string; filesOnlyGeneration?: number };

export type Question =
  /** This one comes first. */
  | {
      type: 'open';
      folder: string;
      parts: Parts;
      base?: string;
      bridge?: string;
      wasClosed: boolean;
      abortedOpenings?: string;
      openingId?: string;
      farewell?: Farewell;
      startMode?: StartMode;
      expectedGeneration?: number;
    }
  | { type: 'connect'; connection: string; port: MessagePort; canAnswer?: boolean }
  | { type: 'preview'; channel: MessagePort; place: PreviewPlace }
  | { type: 'bridge'; address: BridgeAddress | null }
  /** Gets its answer when everything that containers have written is safe. */
  | { type: 'sync' }
  /** Private control channel: manual Suspend (`freeze: true`) with optional bound editor backup manifest. */
  | { type: 'suspend'; editorBackups?: EditorBackupManifest }
  /** Private control channel: optional periodic checkpoint (`freeze: false`) with optional bound editor backup manifest. */
  | { type: 'checkpoint'; editorBackups?: EditorBackupManifest };
export type ToWorker = Question & { id: number };

export type FromWorker =
  /** Each question gets one, with the same number. */
  | { type: 'answer'; id: number; problem?: string; value?: unknown }
  // The others come on their own. `CauldronEvents` describes them.
  | { type: 'open'; ports: OpenPort[] }
  | { type: 'refused'; refusal: Refusal }
  | { type: 'bridge'; state: BridgeState | null }
  | { type: 'broken'; problem: string };

/** The machine, or something that can do what the engine needs of it. */
type Runtime = RuntimeHost & Partial<Pick<Machine, 'servePreview' | 'useBridge' | 'openPort' | 'openPortsAgain' | 'closePort' | 'sync' | 'stop'>>;

const { parent } = platform;
const tell = (message: FromWorker) => parent.post(message);
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
// Questions can come early, and wait for what they need.
const runtime = Promise.withResolvers<Runtime>();
const engine = Promise.withResolvers<WebEngine>();
const network = new Network();
let isStopping = false;
for (const { promise } of [runtime, engine]) promise.catch(() => {}); // `open` says it.

parent.listen(async (message: ToWorker) => {
  let problem: string | undefined;
  let value: unknown;
  try {
    if (message.type === 'open') value = await open(message);
    else if (message.type === 'connect') await serve(message);
    else if (message.type === 'suspend') {
      const backupsJson = message.editorBackups !== undefined ? JSON.stringify(message.editorBackups) : undefined;
      const saved: SavedCheckpoint = JSON.parse(await (await engine.promise).suspend(backupsJson));
      isStopping = true;
      try {
        await (await runtime.promise).stop?.();
      } catch (error) {
        saved.cleanupError = [saved.cleanupError, reasonOf(error)].filter(Boolean).join('\n');
      }
      value = saved;
    } else if (message.type === 'checkpoint') {
      const backupsJson = message.editorBackups !== undefined ? JSON.stringify(message.editorBackups) : undefined;
      const raw = await (await engine.promise).checkpoint(backupsJson);
      value = raw === undefined ? null : JSON.parse(raw);
    } else await askMachine(await runtime.promise, message);
  } catch (error) {
    checkForPanic(error);
    problem = reasonOf(error);
  }
  tell({ type: 'answer', id: message.id, problem, value });
});

async function askMachine(machine: Runtime, message: Question & { type: 'preview' | 'bridge' | 'sync' }): Promise<void> {
  if (message.type === 'preview') await machine.servePreview?.(message.channel, message.place);
  else if (message.type === 'bridge') await network.useBridge(message.address);
  else await machine.sync?.();
}

const tellBroken = (error: unknown) => {
  if (!isStopping) tell({ type: 'broken', problem: reasonOf(error) });
};
/** After a panic, nobody knows what state the engine is in. Other mistakes do not end it. */
const checkForPanic = (error: unknown) => error instanceof WebAssembly.RuntimeError && tellBroken(error);
// A browser goes on after a panic in one of the engine's tasks. Node ends the thread by itself.
globalThis.addEventListener?.('error', ({ error }) => checkForPanic(error));
globalThis.addEventListener?.('unhandledrejection', ({ reason }) => checkForPanic(reason));

/** The browser has just refused the engine's memory, so the page counts as nearly full. */
const makeRoom = () => collectMemories(true);

async function open({
  folder,
  parts,
  base,
  bridge,
  wasClosed,
  abortedOpenings,
  openingId,
  farewell,
  startMode = 'fresh',
  expectedGeneration,
}: Question & { type: 'open' }): Promise<CheckpointOutcome> {
  try {
    // This comes first, because it fails if somebody else uses the folder.
    const storage = await platform.openStorage(folder);
    const [opened, own, engineBuild] = await Promise.all([
      openParts(parts, folder, base, farewell),
      bridge ? findOwnBridge(bridge) : null,
      compileEngine(parts === 'machine').then(async ([module_or_path, build]) => {
        await patiently(() => init({ module_or_path }), makeRoom);
        return build;
      }),
    ]);
    // Three have files in this folder. The machine comes first, because it notices whether they are deleted.
    const { runtime: machine, images } = opened;
    if (engineBuild) bindEngineBuild(machine, engineBuild);
    const vault = new Vault(folder);
    const saveAgain = machine.saveAgain?.bind(machine);
    if (saveAgain) {
      let last: number | undefined;
      machine.saveAgain = async () => {
        const space = await saveAgain();
        const { at, saved } = space.deletion ?? {};
        // Several windows can ask for it.
        if (saved && at !== last) {
          last = at;
          // What it opens is in the storage. So it comes first.
          await vault.saveAgain();
          await storage.saveAgain?.();
          await images.saveAgain?.();
        }
        return space;
      };
    }
    Object.assign(machine, { closedPorts: async () => network.closedPorts() });
    await network.start(storage, opened.runtime, own, opened.canPull);
    // This also passes on what was already asked, so it reaches the machine before any container starts.
    runtime.resolve(opened.runtime);
    const openedResult = await WebEngine.openWithMode(
      storage,
      opened.runtime,
      opened.images,
      vault,
      network,
      wasClosed,
      abortedOpenings,
      openingId,
      startMode,
      expectedGeneration,
    );
    const result: CheckpointOutcome = JSON.parse(openedResult.outcomeJson());
    if (result.kind === 'failed' && parts === 'machine' && startMode === 'resume' && expectedGeneration !== undefined) {
      result.filesOnlyGeneration = expectedGeneration;
    }
    const outcome = startupOutcome(startMode, expectedGeneration, result);
    const live = openedResult.takeEngine();
    openedResult.free();
    if (!live || !isLiveOutcome(startMode, outcome)) {
      isStopping = true;
      live?.free();
      await opened.runtime.stop?.();
      const refusal: CheckpointOutcome = isLiveOutcome(startMode, outcome)
        ? { kind: 'failed', reason: 'The engine did not start.' }
        : outcome;
      engine.reject(new Error('reason' in refusal ? refusal.reason : 'Resume was refused'));
      return refusal;
    }
    // Before that, no client gets an answer.
    await storage.begin?.();
    engine.resolve(live);
    return outcome;
  } catch (error) {
    runtime.reject(error);
    engine.reject(error);
    throw error;
  }
}

async function openParts(parts: Parts, folder: string, base?: string, farewell?: Farewell): Promise<{ runtime: Runtime; images: ImageStoreHost; canPull?: () => boolean }> {
  if (parts === 'machine') {
    return (await import('./machine.ts')).openMachine(folder, {
      base,
      farewell,
      onOpenPorts: (ports, problems) => {
        network.tellPorts(ports, problems);
        tell({ type: 'open', ports });
      },
      onRefused: (refusal) => {
        network.refuse(refusal);
        tell({ type: 'refused', refusal });
      },
      isBridgeUp: () => network.bridgeUp,
      onBridge: (state) => {
        network.tell(state);
        tell({ type: 'bridge', state });
      },
      onBroken: tellBroken,
    });
  }
  if (parts === 'stand-ins') return (await import('./stand-ins.ts')).createStandIns();
  const [machine, images] = await Promise.all([connect<RuntimeHost>(parts.runtime), connect<ImageStoreHost>(parts.images)]);
  return { runtime: machine, images };
}

/** Answers a client until it is gone. docs/docker-api.md describes the messages. */
async function serve({ connection: name, port, canAnswer = false }: Question & { type: 'connect' }): Promise<void> {
  // Otherwise the client would seem to be gone already.
  if (!(await platform.isThere(name, 'client'))) throw new Error('A client has to hold its lock before it connects');
  const theEngine = await engine.promise;
  const leave = await platform.appear(name, 'engine');
  const outlet = {
    send: (message: string) => port.postMessage(JSON.parse(message)),
    sendData: (id: number, data: Uint8Array) => port.postMessage({ type: 'data', id, data }, [data.buffer]),
  };
  const connection = theEngine.connect(outlet, canAnswer);
  let isOpen = true;
  const close = () => {
    if (!isOpen) return;
    isOpen = false;
    connection.free();
    port.close();
    leave();
  };
  port.onmessage = ({ data: message }) => {
    if (!isOpen) return;
    try {
      if (message.type === 'data') connection.receiveData(message.id, message.data);
      else connection.receive(JSON.stringify(message));
    } catch (error) {
      checkForPanic(error);
      console.warn('A client sent something that makes no sense:', error);
      close();
    }
  };
  platform.whenGone(name, 'client', port, close);
}
