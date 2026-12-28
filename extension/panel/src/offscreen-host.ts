// The offscreen document outlives the views and the MV3 service worker.
// Only this owner can confirm that an engine or checkpoint is ready.
import type { Cauldron, CheckpointOutcome, SavedCheckpoint } from '../../../core/web/cauldron.ts';
import { stopAfterFailedStart } from '../../../core/web/startup.ts';
import type { ResumeRequest } from './resume.ts';
import type { ExtensionLifecyclePhase, StartMode } from './toolbar-state.ts';

export type ManagedCauldron = Pick<Cauldron, 'ready' | 'outcome' | 'accept' | 'suspend' | 'configureCheckpoints' | 'connect' | 'stop'>;

interface OpenCauldronOptions {
  startMode: StartMode;
  expectedGeneration?: number;
  automatic: boolean;
  filesOnly: ResumeRequest['expectedFilesOnly'];
  fallbackAfterRefusal: boolean;
  onBroken: (error: Error) => void;
}

interface OffscreenResult {
  ok: boolean;
  hostId: string;
  phase: ExtensionLifecyclePhase;
  epoch: number;
  error?: string;
}

export interface OffscreenStartResult extends OffscreenResult {
  mode?: StartMode;
  filesOnlyGeneration?: number;
  generation?: number;
  savedAt?: number;
}

export interface OffscreenSuspendResult extends OffscreenResult {
  saved?: SavedCheckpoint;
}

export interface OffscreenStopResult extends OffscreenResult {
  marked: boolean;
}

type CheckpointInfo = Pick<SavedCheckpoint, 'generation' | 'savedAt'>;

export interface OffscreenEngineDeps {
  openCauldron(options: OpenCauldronOptions): ManagedCauldron;
  beforeAttach(engine: ManagedCauldron, outcome: CheckpointOutcome): Promise<void>;
  publishPhase(hostId: string, phase: ExtensionLifecyclePhase, epoch: number, meta?: CheckpointInfo): void;
  markExplicitStopUnderLock(): Promise<void>;
  onEngineAttached(cauldron: ManagedCauldron): void;
  onEngineDetached(): void;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class OffscreenEngineManager {
  readonly hostId = crypto.randomUUID();
  readonly #deps: OffscreenEngineDeps;
  #epoch = 0;
  #phase: ExtensionLifecyclePhase = 'stopped';
  #engine?: ManagedCauldron;
  #mode?: StartMode;
  #confirmed?: CheckpointInfo;
  #start?: Promise<OffscreenStartResult>;
  #suspend?: Promise<OffscreenSuspendResult>;
  #stop?: Promise<OffscreenStopResult>;
  #retired?: 'stopping' | 'stopped';

  constructor(deps: OffscreenEngineDeps) {
    this.#deps = deps;
  }

  queryPhase() {
    return {
      hostId: this.hostId,
      phase: this.#phase,
      epoch: this.#epoch,
      retired: this.#retired,
      startedMode: this.#mode,
      confirmedGeneration: this.#confirmed?.generation,
      savedAt: this.#confirmed?.savedAt,
    };
  }

  #result(error?: string): OffscreenResult {
    return { ok: !error, error, hostId: this.hostId, epoch: this.#epoch, phase: this.#phase };
  }

  #publish(phase: ExtensionLifecyclePhase): void {
    this.#phase = phase;
    this.#deps.publishPhase(this.hostId, phase, ++this.#epoch, this.#confirmed);
  }

  #detach(): void {
    this.#engine = undefined;
    this.#mode = undefined;
    this.#confirmed = undefined;
    this.#deps.onEngineDetached();
  }

  async start(mode: StartMode, expectedGeneration?: number, automatic = false, filesOnly: ResumeRequest['expectedFilesOnly'] = false, fallbackAfterRefusal = false): Promise<OffscreenStartResult> {
    if (this.#retired) return this.#result('Cauldron was stopped.');
    if (this.#suspend) return this.#result('Suspend in progress.');
    if (this.#start) return this.#start;
    if (this.#phase === 'running') {
      return { ...this.#result(), mode: this.#mode, ...this.#confirmed };
    }
    const opening = this.#open(mode, expectedGeneration, automatic, filesOnly, fallbackAfterRefusal);
    this.#start = opening;
    try {
      return await opening;
    } finally {
      if (this.#start === opening) this.#start = undefined;
    }
  }

  async #open(mode: StartMode, expectedGeneration: number | undefined, automatic: boolean, filesOnly: ResumeRequest['expectedFilesOnly'], fallbackAfterRefusal: boolean): Promise<OffscreenStartResult> {
    this.#publish(mode === 'resume' || filesOnly ? 'resuming' : 'starting');
    let engine: ManagedCauldron | undefined;
    let filesOnlyGeneration: number | undefined;
    try {
      engine = this.#deps.openCauldron({
        startMode: mode, expectedGeneration, automatic, filesOnly, fallbackAfterRefusal,
        onBroken: () => {
          if (this.#retired || this.#engine !== engine) return;
          const attached = this.#phase === 'running';
          this.#detach();
          // Only the startup controller can decide whether this folder needs a Resume warning.
          if (attached || this.#suspend) this.#publish('problem');
        },
      });
      this.#engine = engine;
      const outcome = await engine.outcome;
      if (mode === 'resume' && outcome.kind === 'failed' && expectedGeneration !== undefined &&
          expectedGeneration > 0 && Number.isSafeInteger(expectedGeneration) && outcome.filesOnlyGeneration === expectedGeneration) {
        filesOnlyGeneration = expectedGeneration;
      }
      await engine.ready;
      if (mode === 'resume' && (outcome.kind !== 'resumed' || outcome.lostRuns.length ||
          (expectedGeneration !== undefined && expectedGeneration !== outcome.generation))) {
        throw new Error('Checkpoint mismatch.');
      }
      if (this.#retired || engine !== this.#engine) throw new Error('Engine unavailable.');
      await this.#deps.beforeAttach(engine, outcome);
      if (this.#retired || engine !== this.#engine) throw new Error('Engine unavailable.');

      this.#mode = mode;
      this.#confirmed = outcome.kind === 'resumed' ? { generation: outcome.generation, savedAt: outcome.savedAt } : undefined;
      this.#deps.onEngineAttached(engine);
      this.#publish('running');
      return { ...this.#result(), mode, ...this.#confirmed };
    } catch (error) {
      if (this.#retired) return this.#result('Cauldron was stopped.');
      if (engine && this.#engine === engine) {
        this.#detach();
        stopAfterFailedStart(engine, error);
      }
      this.#publish(mode === 'resume' || filesOnly ? 'suspended' : 'problem');
      return { ...this.#result(errorMessageOf(error) || 'Engine unavailable.'), filesOnlyGeneration };
    }
  }

  async suspend(): Promise<OffscreenSuspendResult> {
    if (this.#suspend) return this.#suspend;
    if (!this.#engine || this.#retired || this.#phase !== 'running') return this.#result('Cauldron is not running.');
    const engine = this.#engine;
    this.#publish('suspending');
    const saving = (async () => {
      try {
        const saved = await engine.suspend();
        if (this.#retired || this.#engine !== engine) return this.#result('Engine unavailable.');
        this.#detach();
        this.#confirmed = { generation: saved.generation, savedAt: saved.savedAt };
        this.#publish('suspended');
        return { ...this.#result(), saved };
      } catch (error) {
        if (!this.#retired && this.#engine === engine) this.#publish('running');
        return this.#result(errorMessageOf(error) || 'Checkpoint failed.');
      }
    })();
    this.#suspend = saving;
    try {
      return await saving;
    } finally {
      this.#suspend = undefined;
    }
  }

  async stopExplicit(): Promise<OffscreenStopResult> {
    if (this.#stop) return this.#stop;
    this.#retired = 'stopping';
    const engine = this.#engine;
    this.#detach();
    this.#phase = 'stopped';
    ++this.#epoch;
    this.#stop = (async () => {
      try {
        if (engine) await engine.stop({ explicit: true });
        else await this.#deps.markExplicitStopUnderLock();
        return { ...this.#result(), marked: true };
      } catch (error) {
        return { ...this.#result(errorMessageOf(error) || 'Stop failed.'), marked: false };
      } finally {
        this.#retired = 'stopped';
      }
    })();
    return this.#stop;
  }
}
