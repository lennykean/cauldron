/**
 * The entry point to Cauldron, for pages and for Node: starts everything that runs containers, and
 * connects clients to it.
 *
 *     const cauldron = Cauldron.open({ folder: 'my-containers' });
 *     const { port } = await cauldron.connect();
 *     const docker = new DockerClient(new MessageConnection(messagePortChannel(port)));
 */

import { platform } from '#platform';
import { createFarewell } from '../../machine/src/farewell.ts';
import type { BridgeAddress, BridgeState, OpenPort, PreviewPlace, Refusal } from '../../machine/src/machine.ts';
import type { ImageStoreHost, RuntimeHost } from '../../machine/src/types.ts';
import type { WorkerHandle } from '../../machine/src/platform.ts';
import { serve } from './remote.ts';
import { markExplicitStop, probeDurableState, type CheckpointProbe } from './probe.ts';
import { isLiveOutcome, planStartup, startupOutcome } from './startup.ts';
import type {
  CheckpointOutcome,
  EditorBackupManifest,
  FromWorker,
  Parts,
  Question,
  SavedCheckpoint,
  StartMode,
} from './worker.ts';

export { markExplicitStop, probeDurableState, type CheckpointProbe, type DurableProbe, type ProbeOptions } from './probe.ts';
export type {
  CheckpointOutcome,
  EditorBackupCopy,
  EditorBackupManifest,
  EditorBackupView,
  SavedCheckpoint,
  StartMode,
} from './worker.ts';

export interface SuspendOptions {
  /** Optional multi-view editor backup manifest to bind atomically to the checkpoint generation. */
  editorBackups?: EditorBackupManifest;
}

export interface CheckpointSchedule {
  enabled: boolean;
  /** Timer delay in milliseconds, between 1 and 2,147,483,647 when enabled. */
  intervalMs: number;
}

export interface CauldronOptions {
  /**
   * Where everything is kept: a folder in the browser's private file system, or a path in Node. Only
   * one Cauldron at a time can use it.
   */
  folder?: string;
  /**
   * What runs the containers, and where the images are:
   *
   * - `machine`: the real ones.
   * - `stand-ins`: a few images that have no files, and a small shell that has no kernel. That is
   *   enough to try out a user interface.
   * - Any others.
   */
  parts?: 'machine' | 'stand-ins' | { runtime: RuntimeHost; images: ImageStoreHost };
  /** Where the files of the machine are, if a bundler has moved this code. */
  base?: string;
  /**
   * Where the page's server may have a cauldron-bridge, such as `http://cauldron.localhost:2739/bridge`. If it is
   * there, containers use it from the start, unless somebody has turned it off.
   */
  bridge?: string;
  /** Whether to start fresh (default) or resume from a durable checkpoint before starting containers. */
  startMode?: StartMode;
  /** Automatic cold install or opt-in resume. Recheck the decision under folder ownership. */
  automatic?: boolean;
  /** Status shown with the warning that only saved files can be opened. */
  filesOnly?: CheckpointProbe['status'] | false;
  /** The engine refused the same generation despite a successful machine probe. */
  fallbackAfterRefusal?: boolean;
  /** Pin a resume or confirm the checkpoint generation from the files-only warning. */
  expectedGeneration?: number;
  /**
   * Shared multi-view editor backup coordinator invoked around BOTH manual `suspend()` and
   * periodic/automatic `checkpoint()` so edits stay capture-locked through commit and every
   * committed checkpoint binds exact dirty named + untitled versions.
   */
  withEditorBackups?<T>(whileLocked: (manifest: EditorBackupManifest) => Promise<T>): Promise<T>;
}

/** What Cauldron tells without being asked. All but the last one only come from the real machine. */
export interface CauldronEvents {
  /** The TCP ports that lead into containers now, whenever that changes. */
  onOpenPorts?(ports: OpenPort[]): void;
  /** A program could not reach something outside, and the user can do something about it. */
  onRefused?(refusal: Refusal): void;
  /** cauldron-bridge was found or lost. Null if `useBridge(null)` has let go of it. */
  onBridge?(state: BridgeState | null): void;
  /**
   * The engine or the machine broke, after it was ready. All containers have stopped, and the clients'
   * connections end. What is stored is still there, so another Cauldron can go on with it.
   */
  onBroken?(error: Error): void;
  /** An automatic periodic checkpoint committed durably. */
  onCheckpoint?(saved: SavedCheckpoint): void;
  /** An automatic periodic checkpoint failed; the live engine remains running and usable. */
  onCheckpointError?(error: Error): void;
}

export interface ConnectOptions {
  /**
   * Somebody sits in front of this client, and says through it which project may use their logins. That is only true
   * for the page itself. Programs in containers and extensions of the editor could otherwise allow it themselves.
   */
  canAnswer?: boolean;
}

/** A connection of a client. */
export interface ClientConnection {
  /** It speaks the messages from docs/docker-api.md. */
  port: MessagePort;
  disconnect(): void;
}

/** How long the worker may take to answer. Restoring many containers can take a while, on a busy PC. */
const PATIENCE = 120_000;
const STOPPED = 'Cauldron has stopped';

export class Cauldron {
  /** Resolves when everything from the last time is restored. */
  readonly ready: Promise<void>;
  /** Typed startup outcome (`fresh-cold`, `resumed`, `conflict-disk-newer`, `incompatible`, `failed`). */
  readonly outcome: Promise<CheckpointOutcome>;
  #worker: WorkerHandle | undefined;
  #release: (() => void | Promise<void>) | undefined;
  #releaseDone: Promise<void> = Promise.resolve();
  readonly #released = Promise.withResolvers<void>();
  readonly #events: CauldronEvents;
  readonly #folder: string;
  readonly #withEditorBackups?: <T>(whileLocked: (manifest: EditorBackupManifest) => Promise<T>) => Promise<T>;
  /** The worker is there, and takes questions. */
  readonly #started = Promise.withResolvers<void>();
  /** Settles to `true` once `#release` is held, or `false` if opening failed before reserving. */
  readonly #reserved = Promise.withResolvers<boolean>();
  #openingClose: 'ready' | readonly string[] | undefined;
  #isReady = false;
  #hasStopped = false;
  #hasOwnership = false;
  #holdingOwnership = false;
  #activeMarkerOps = 0;
  #releasePending = false;
  #explicitStop: Promise<void> | undefined;
  #markerOp: Promise<void> = Promise.resolve();
  #checkpointTimer: ReturnType<typeof setTimeout> | undefined;
  #checkpointConfig: CheckpointSchedule = { enabled: false, intervalMs: 0 };
  #checkpointEpoch = 0;
  #checkpointInFlight?: Promise<void>;
  #suspending = false;
  /** The questions that wait for their answer. A problem ends them. */
  readonly #questions = new Map<number, (problem?: string, value?: unknown) => void>();
  #nextQuestion = 1;
  #forgetPage: (() => void) | undefined;

  private constructor(options: CauldronOptions & CauldronEvents) {
    this.#events = options;
    this.#folder = options.folder ?? 'cauldron';
    this.#withEditorBackups = options.withEditorBackups;
    const opening = this.#open(options);
    this.outcome = opening.then(({ outcome }) => outcome);
    this.ready = opening.then(({ live, outcome }) => {
      if (!live) throw new Error('reason' in outcome ? outcome.reason : 'Resume was refused');
    });
    // Not everybody looks at them.
    this.ready.catch(() => {});
    this.outcome.catch(() => {});
    this.#started.promise.catch(() => {});
    this.#reserved.promise.catch(() => {});
    this.#released.promise.catch(() => {});
  }

  /**
   * Returns at once, while everything still loads. Clients can already connect, and get their answers
   * later. If something is wrong, `ready` says what, and the clients' connections end.
   */
  static open(options: CauldronOptions & CauldronEvents = {}): Cauldron {
    return new Cauldron(options);
  }

  /** Waits until everything is ready. */
  static async start(options: CauldronOptions & CauldronEvents = {}): Promise<Cauldron> {
    const cauldron = Cauldron.open(options);
    await cauldron.ready;
    return cauldron;
  }

  async #open({
    parts = 'stand-ins', base, bridge, startMode = 'fresh', automatic = false, filesOnly = false,
    fallbackAfterRefusal = false, expectedGeneration,
  }: CauldronOptions): Promise<{ live: boolean; outcome: CheckpointOutcome }> {
    const folder = this.#folder;
    try {
      this.#release = await platform.reserve(folder);
      this.#hasOwnership = true;
      this.#reserved.resolve(true);
      if (this.#hasStopped) throw new Error(STOPPED);
      if (expectedGeneration !== undefined && ((!filesOnly && startMode !== 'resume') || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1)) {
        throw new Error('Invalid checkpoint generation');
      }
      if (filesOnly && (automatic || startMode !== 'fresh')) throw new Error('Opening saved files requires a manual fresh start');
      if (fallbackAfterRefusal && (filesOnly !== 'ready' || expectedGeneration === undefined)) throw new Error('Missing refused checkpoint generation');
      if (automatic || filesOnly || (parts === 'machine' && startMode === 'resume')) {
        // A different owner may have used the folder since the view made its decision.
        // Check again before opening a journal or starting a project.
        const probe = await probeDurableState(folder, { base, verifyPayload: !!filesOnly || startMode === 'resume' });
        const plan = planStartup(probe, startMode, expectedGeneration, automatic, filesOnly, fallbackAfterRefusal);
        if (this.#hasStopped) throw new Error(STOPPED);
        if ('refused' in plan) return await this.#refuse(plan.refused);
        const { preserveGeneration } = plan;
        if (preserveGeneration !== undefined) {
          await this.#withMarkerOp(() => {
            if (this.#hasStopped || !this.#hasOwnership) throw new Error(STOPPED);
            return platform.keepCheckpoint(folder, preserveGeneration);
          });
          if (this.#hasStopped) throw new Error(STOPPED);
        }
        expectedGeneration = plan.expectedGeneration;
      }
      if (parts === 'machine' && base) platform.keepMachineCode?.(base);
      const closed = platform.wasClosed(folder);
      const wasReady = closed === 'ready';
      const aborted = Array.isArray(closed) ? closed : [];
      const openingId = crypto.randomUUID();
      const openingNote = wasReady ? undefined : [...aborted, openingId];
      // Pages with stand-ins may not have shared memory, and have nothing in it.
      const farewell = parts === 'machine' && platform.whenLeaving ? createFarewell() : undefined;
      const stopLeaving = farewell && platform.whenLeaving!(farewell);
      // Listen as soon as opening can raise the restart counter. If the last run closed cleanly, preserve that;
      // otherwise note only the aborted opening IDs so a close during opening takes back only its own count and
      // never erases earlier crashes.
      let stopClosing: (() => void) | undefined = platform.noteClosing(folder, openingNote);
      this.#openingClose = wasReady ? 'ready' : openingNote;
      const stops: ((() => void) | undefined)[] = [stopLeaving];
      this.#forgetPage = () => {
        stopClosing?.();
        stopClosing = undefined;
        stops.forEach((stop) => stop?.());
      };
      this.#worker = platform.startWorker();
      this.#worker.listen((message: FromWorker) => this.#receive(message));
      this.#worker.onError((error) => this.#break(error));
      const [theirs, transfer] = share(parts);
      const opening = this.#ask<CheckpointOutcome>(
        {
          type: 'open',
          folder,
          parts: theirs,
          base,
          bridge,
          wasClosed: wasReady,
          abortedOpenings: aborted.length ? aborted.join(',') : undefined,
          openingId,
          farewell,
          startMode,
          expectedGeneration,
        },
        transfer,
      );
      this.#started.resolve();
      const outcome = startupOutcome(startMode, expectedGeneration, await opening);
      if (!isLiveOutcome(startMode, outcome)) return await this.#refuse(outcome);
      if (this.#hasStopped) throw new Error(STOPPED);
      await this.#withMarkerOp(() => {
        if (this.#hasStopped || !this.#hasOwnership) throw new Error(STOPPED);
        return markExplicitStop(folder, false);
      });
      if (this.#hasStopped) throw new Error(STOPPED);
      this.#isReady = true;
      this.#openingClose = undefined;
      if (!wasReady) {
        stopClosing?.();
        stopClosing = platform.noteClosing(folder);
      }
      stops.push(platform.whenHidden(() => void this.sync().catch(() => {})));
      this.#armCheckpointTimer();
      return {
        live: true,
        outcome: filesOnly ? { kind: 'fresh-no-checkpoint', reason: 'Only saved files were opened.' } : outcome,
      };
    } catch (error) {
      this.#reserved.resolve(false);
      this.#started.reject(error);
      this.#end((error as Error).message);
      await this.#released.promise;
      throw error;
    }
  }

  async #refuse(outcome: CheckpointOutcome): Promise<{ live: false; outcome: CheckpointOutcome }> {
    const reason = 'reason' in outcome ? outcome.reason : 'Resume was refused';
    this.#end(reason);
    await this.#released.promise;
    return { live: false, outcome };
  }

  /**
   * Connects a client. When the connection ends, for whatever reason, the port gets a `close` event.
   * When this page is gone, the engine forgets the client. To leave before that, call `disconnect`.
   */
  async connect(options: ConnectOptions = {}): Promise<ClientConnection> {
    const name = `cauldron-${crypto.randomUUID()}`;
    const { port1, port2: port } = new MessageChannel();
    const leave = await platform.appear(name, 'client');
    let isOpen = true;
    // A port in Node says itself that it was closed. In a browser, we have to do it.
    let hasSaidIt = false;
    port.addEventListener('close', () => (hasSaidIt = true));
    const disconnect = () => {
      if (!isOpen) return;
      isOpen = false;
      port.close();
      leave();
      setTimeout(() => hasSaidIt || port.dispatchEvent(new Event('close')));
    };
    // Until then, the port keeps what the client sends.
    this.accept(name, port1, options).then(
      () => isOpen && platform.whenGone(name, 'engine', port, disconnect),
      disconnect,
    );
    return { port, disconnect };
  }

  /**
   * Connects a client in another page of the browser. That page has the other end of the port. It
   * must already have taken the client's side of the connection `name`. See presence.ts.
   */
  async accept(name: string, port: MessagePort, { canAnswer }: ConnectOptions = {}): Promise<void> {
    await this.ready;
    return this.#askLater({ type: 'connect', connection: name, port, canAnswer }, [port]);
  }

  /**
   * Answers the requests of a preview with what a container has at a published port. The other end of
   * `channel` is in the preview's service worker. `PreviewHost` in preview/host.ts calls this. The
   * stand-ins never answer.
   */
  async servePreview(channel: MessagePort, place: PreviewPlace): Promise<void> {
    await this.ready;
    return this.#askLater({ type: 'preview', channel, place }, [channel]);
  }

  /**
   * Turns cauldron-bridge on, or off with null. `onBridge` says whether it answers. Programs that
   * already run use it from then on, and published ports open on the PC. Cauldron remembers it, so
   * the bridge is on again when somebody opens the same folder. Clients can change it, too.
   */
  useBridge(address: BridgeAddress | null): Promise<void> {
    return this.#askLater({ type: 'bridge', address });
  }

  /**
   * Resolves when everything that containers have written so far is safe. That also happens by itself:
   * every few seconds, when a container ends, and when the user leaves the page.
   */
  sync(): Promise<void> {
    return this.#askLater({ type: 'sync' });
  }

  /**
   * Manual Suspend over the private worker control channel: commits a fresh durable checkpoint at
   * one frozen boundary, clears any explicit-stop marker, and terminates the engine ONLY after
   * durable commit succeeds. On failure, leaves the live engine running and usable.
   */
  async suspend(options?: SuspendOptions): Promise<SavedCheckpoint> {
    if (this.#suspending) throw new Error('Suspend is already in progress');
    this.#suspending = true;
    this.#checkpointEpoch++;
    this.#clearCheckpointTimer();
    try {
      await this.ready;
      // Wait for publication and the release of every view before asking for fresh backups.
      // A failed periodic save leaves this request free to make its own attempt.
      await this.#checkpointInFlight;
      await this.#withMarkerOp(() => {
        if (this.#hasStopped || !this.#hasOwnership) throw new Error(STOPPED);
        return markExplicitStop(this.#folder, false);
      });
      if (this.#hasStopped) throw new Error(STOPPED);
      const saved = await this.#save('suspend', options);
      if (!saved) throw new Error('Suspend did not save a checkpoint');
      if (this.#hasStopped) throw new Error(STOPPED);
      try {
        platform.noteClosed(this.#folder);
      } catch (error) {
        // The worker has already committed and stopped. A failed close note cannot undo that.
        saved.cleanupError = [saved.cleanupError, String(error)].filter(Boolean).join('\n');
      }
      this.#end('Cauldron is suspended');
      await this.#released.promise;
      return saved;
    } finally {
      this.#suspending = false;
      this.#armCheckpointTimer();
    }
  }

  /**
   * Optional periodic checkpoint over the private worker control channel while keeping the engine
   * running. Uses the same shared `withEditorBackups` coordinator as manual `suspend()` when
   * configured so dirty named/untitled editor changes are never missed or dropped.
   * Returns `null` if busy or idle with no engine or editor changes.
   */
  checkpoint(options?: SuspendOptions): Promise<SavedCheckpoint | null> {
    return this.#checkpoint(options);
  }

  async #checkpoint(options?: SuspendOptions, epoch?: number): Promise<SavedCheckpoint | null> {
    if (this.#hasStopped) throw new Error(STOPPED);
    if (this.#suspending || this.#checkpointInFlight) return null;
    const done = Promise.withResolvers<void>();
    this.#checkpointInFlight = done.promise;
    this.#clearCheckpointTimer();
    try {
      await this.ready;
      if (this.#hasStopped) throw new Error(STOPPED);
      if (this.#suspending || (epoch !== undefined && epoch !== this.#checkpointEpoch)) return null;
      return await this.#save('checkpoint', options, epoch);
    } finally {
      this.#checkpointInFlight = undefined;
      done.resolve();
      this.#armCheckpointTimer();
    }
  }

  async #save(type: 'suspend' | 'checkpoint', options?: SuspendOptions, epoch?: number): Promise<SavedCheckpoint | null> {
    const publication: { result?: Promise<SavedCheckpoint | null> } = {};
    let accepting = true;
    const commit = (editorBackups?: EditorBackupManifest): Promise<SavedCheckpoint | null> => {
      if (!accepting || publication.result) throw new Error('Editor backups were already released or used');
      // The timer may have been disabled while editors were preparing backups.
      publication.result = epoch !== undefined && epoch !== this.#checkpointEpoch
        ? Promise.resolve(null)
        : this.#askLater<SavedCheckpoint | null>({ type, editorBackups });
      return publication.result;
    };
    if (options?.editorBackups !== undefined || !this.#withEditorBackups) return commit(options?.editorBackups);
    try {
      await this.#withEditorBackups(commit);
    } catch (error) {
      accepting = false;
      // If releasing the editors failed after a commit, report it separately from the save.
      const saved = await publication.result;
      if (!saved) throw error;
      return { ...saved, cleanupError: [saved.cleanupError, String(error)].filter(Boolean).join('\n') };
    } finally {
      accepting = false;
    }
    if (!publication.result) throw new Error('Editor backups were not confirmed');
    return publication.result;
  }

  /**
   * Configures automatic non-overlapping periodic checkpoints on this live Cauldron owner.
   * Cancels any pending timer immediately on disable, reconfiguration, manual Suspend, Stop, or break.
   */
  configureCheckpoints(config: CheckpointSchedule): void {
    if (config.enabled && (!Number.isFinite(config.intervalMs) || config.intervalMs < 1 || config.intervalMs > 2_147_483_647)) {
      throw new RangeError('Checkpoint interval is outside the timer range');
    }
    const intervalMs = config.enabled ? Math.floor(config.intervalMs) : 0;
    if (this.#checkpointConfig.enabled === config.enabled && this.#checkpointConfig.intervalMs === intervalMs) return;
    this.#checkpointEpoch++;
    this.#checkpointConfig = { enabled: config.enabled, intervalMs };
    this.#armCheckpointTimer();
  }

  /** Stops at once. Everything that was running is lost, and what is stored is still there. */
  stop(): void;
  /**
   * Explicit Stop: stops the worker, persists the durable `stopped` marker while still holding
   * folder ownership, and releases ownership only after persistence settles. Rejects visibly if
   * persisting the marker fails or if this instance does not hold ownership.
   */
  stop(options: { explicit: true }): Promise<void>;
  stop(options?: { explicit?: boolean }): void | Promise<void>;
  stop(options?: { explicit?: boolean }): void | Promise<void> {
    if (options?.explicit) return this.stopExplicit();
    if (this.#hasStopped) return;
    try {
      // As for a page that closes, only if opening had begun and nothing broke.
      if (this.#isReady || this.#openingClose === 'ready') platform.noteClosed(this.#folder);
      else if (this.#openingClose) platform.noteClosed(this.#folder, this.#openingClose);
    } finally {
      this.#end(STOPPED);
    }
  }

  /** Async explicit Stop that holds folder ownership until the `stopped` marker persists. */
  stopExplicit(): Promise<void> {
    if (this.#explicitStop) return this.#explicitStop;
    const promise = this.#runExplicitStop();
    this.#explicitStop = promise;
    return promise;
  }

  async #runExplicitStop(): Promise<void> {
    if (this.#hasStopped && !this.#hasOwnership) {
      throw new Error(STOPPED);
    }
    // The close note is for crash accounting. Even if it fails, Stop must prevent automatic startup.
    const errors: unknown[] = [];
    this.#holdingOwnership = true;
    try {
      this.stop();
    } catch (error) {
      errors.push(error);
    }
    try {
      const ownsFolder = await this.#reserved.promise;
      if (!ownsFolder || !this.#hasOwnership || !this.#release) {
        throw new Error('Cannot persist explicit stop without folder ownership');
      }
      await this.#withMarkerOp(() => markExplicitStop(this.#folder, true));
    } catch (error) {
      errors.push(error);
    } finally {
      this.#holdingOwnership = false;
      this.#requestRelease();
      await this.#released.promise;
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, errors.map(String).join('\n'));
  }

  #withMarkerOp(action: () => Promise<void>): Promise<void> {
    this.#activeMarkerOps++;
    const run = this.#markerOp.catch(() => {}).then(action);
    const settled = run.finally(() => {
      this.#activeMarkerOps--;
      this.#tryRelease();
    });
    this.#markerOp = settled;
    return settled;
  }

  /** Nothing works any more. Fires `onBroken` only after folder ownership is actually released. */
  #break(error: Error): void {
    if (this.#hasStopped) return;
    const wasReady = this.#isReady;
    this.#end(error.message);
    if (wasReady) {
      void this.#released.promise.then(() => this.#events.onBroken?.(error));
    }
  }

  /** Without the worker, all clients notice that they are alone. */
  #end(reason: string): void {
    this.#hasStopped = true;
    this.#started.reject(new Error(reason));
    this.#checkpointEpoch++;
    this.#clearCheckpointTimer();
    this.#worker?.terminate();
    for (const finish of this.#questions.values()) finish(reason);
    this.#forgetPage?.();
    this.#requestRelease();
  }

  #clearCheckpointTimer(): void {
    if (this.#checkpointTimer !== undefined) {
      clearTimeout(this.#checkpointTimer);
      this.#checkpointTimer = undefined;
    }
  }

  #armCheckpointTimer(): void {
    this.#clearCheckpointTimer();
    if (!this.#checkpointConfig.enabled || !this.#isReady || this.#hasStopped || this.#suspending || this.#checkpointInFlight) return;
    const epoch = this.#checkpointEpoch;
    this.#checkpointTimer = setTimeout(() => {
      void this.#runScheduledCheckpoint(epoch);
    }, this.#checkpointConfig.intervalMs);
  }

  async #runScheduledCheckpoint(epoch: number): Promise<void> {
    if (epoch !== this.#checkpointEpoch) return;
    this.#checkpointTimer = undefined;
    let saved: SavedCheckpoint | null;
    try {
      saved = await this.#checkpoint(undefined, epoch);
    } catch (error) {
      if (epoch === this.#checkpointEpoch) {
        this.#events.onCheckpointError?.(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    if (saved && epoch === this.#checkpointEpoch) this.#events.onCheckpoint?.(saved);
  }

  #requestRelease(): void {
    this.#releasePending = true;
    this.#tryRelease();
  }

  #tryRelease(): void {
    if (!this.#releasePending || this.#holdingOwnership || this.#activeMarkerOps > 0) return;
    this.#hasOwnership = false;
    const release = this.#release;
    this.#release = undefined;
    if (release) {
      this.#releaseDone = Promise.resolve(release()).catch(() => {});
    }
    void this.#releaseDone.then(() => this.#released.resolve());
  }

  #receive(message: FromWorker): void {
    if (message.type === 'answer') this.#questions.get(message.id)?.(message.problem, message.value);
    else if (message.type === 'open') this.#events.onOpenPorts?.(message.ports);
    else if (message.type === 'refused') this.#events.onRefused?.(message.refusal);
    else if (message.type === 'bridge') this.#events.onBridge?.(message.state);
    else this.#break(new Error(message.problem));
  }

  /** Asks as soon as there is a worker. It keeps the question until it can answer. */
  async #askLater<T = void>(question: Question, transfer: Transferable[] = []): Promise<T> {
    await this.#started.promise;
    if (this.#hasStopped) throw new Error(STOPPED);
    return this.#ask<T>(question, transfer);
  }

  #ask<T = void>(question: Question, transfer: Transferable[] = []): Promise<T> {
    const id = this.#nextQuestion++;
    return new Promise<T>((resolve, reject) => {
      const finish = (problem?: string, value?: unknown) => {
        clearTimeout(timer);
        this.#questions.delete(id);
        if (problem === undefined) resolve(value as T);
        else reject(new Error(problem));
      };
      // A timeout cannot cancel an in-progress publication. Keep the editor barrier and
      // writer slot until the worker confirms the result, breaks or is stopped.
      const timer = question.type === 'suspend' || question.type === 'checkpoint'
        ? undefined
        : setTimeout(() => finish('The engine does not answer'), PATIENCE);
      this.#questions.set(id, finish);
      try {
        this.#worker!.post({ ...question, id }, transfer);
      } catch (error) {
        clearTimeout(timer);
        this.#questions.delete(id);
        reject(error);
      }
    });
  }
}

/** The machine and the images stay in this thread, and the worker gets ports to them. */
function share(parts: NonNullable<CauldronOptions['parts']>): [Parts, Transferable[]] {
  if (typeof parts === 'string') return [parts, []];
  const [runtime, images] = [new MessageChannel(), new MessageChannel()];
  serve(runtime.port1, parts.runtime);
  serve(images.port1, parts.images);
  return [{ runtime: runtime.port2, images: images.port2 }, [runtime.port2, images.port2]];
}
