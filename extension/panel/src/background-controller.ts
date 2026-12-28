// Serialize startup decisions and user actions in the service worker. The offscreen
// host can still report progress (including after a worker wake) during an action.
import { DEFAULT_ENVIRONMENT_SETTINGS } from '../../../editor/web/environment-settings.ts';
import { changedCheckpoint, checkpointGeneration, checkpointWarning, filesOnlyWarning, formatFailureReason } from '../../../editor/web/suspend-policy.ts';
import { RESTORE_BUSY, RESTORE_NEEDS_EDITOR, RESTORE_UNAVAILABLE, type SettingsLoadResult } from './environment.ts';
import { filesOnlyReason, type ResumeRequest } from './resume.ts';
import type { OffscreenStartResult, OffscreenStopResult, OffscreenSuspendResult } from './offscreen-host.ts';
import {
  createToolbarApplier, decideStartup, isLiveEnginePhase, nextToolbarState, toolbarDescriptor, toolbarForDecision,
  type DurableStateProbe, type ExtensionLifecyclePhase, type StartMode, type StartupDecision, type StartupTrigger,
  type SuspendReason, type ToolbarDescriptor, type ToolbarState,
} from './toolbar-state.ts';

interface Notice {
  settingsError?: string;
  checkpointError?: string;
  recoveryError?: string;
}

export interface LiveHostState extends Notice {
  hostId: string;
  phase: ExtensionLifecyclePhase;
  epoch: number;
  retired?: 'stopping' | 'stopped';
  confirmedGeneration?: number;
  savedAt?: number;
}

export interface ToolbarHost {
  previous: Promise<ControllerSnapshot | undefined>;
  applyToolbar(descriptor: ToolbarDescriptor): Promise<void>;
  hasOffscreen(): Promise<boolean>;
  queryOffscreenPhase(): Promise<LiveHostState | undefined>;
  restorePending(): Promise<boolean>;
  probeDurable(): Promise<DurableStateProbe>;
  loadSettings(): Promise<SettingsLoadResult>;
  startOffscreen(mode: StartMode, expectedGeneration: number | undefined, automatic: boolean, filesOnly: ResumeRequest['expectedFilesOnly'], fallbackAfterRefusal: boolean): Promise<OffscreenStartResult>;
  suspendOffscreen(): Promise<OffscreenSuspendResult>;
  stopOffscreenExplicit(): Promise<OffscreenStopResult>;
  closeOffscreen(): Promise<void>;
  markExplicitStop(stopped: boolean): Promise<void>;
  broadcastState(snapshot: ControllerSnapshot): void;
}

interface Status extends Notice {
  phase: ExtensionLifecyclePhase | 'restore-pending';
  toolbarState: ToolbarState;
  generation?: number;
  savedAt?: number;
}

export type ReconcileResult = (StartupDecision | { action: 'error' }) & Status & { error?: string };

export interface ControllerSnapshot extends Status {
  reason?: SuspendReason;
  message?: string;
  lastError?: string;
  lastDecision?: ReconcileResult;
  lastTrigger?: StartupTrigger;
  explicitlyStopped?: boolean;
  fallbackAfterRefusal?: boolean;
  // Each service worker starts counting again. A retained view compares revisions only within a worker.
  owner: string;
  revision: number;
}

export interface ActionOutcome {
  ok: boolean;
  snapshot: ControllerSnapshot;
  generation?: number;
  savedAt?: number;
  error?: string;
}

export class BackgroundLifecycleController {
  readonly #host: ToolbarHost;
  readonly #applyToolbar: ReturnType<typeof createToolbarApplier>;
  readonly #state: ControllerSnapshot;
  #queue = Promise.resolve();
  #hostId?: string;
  #hostEpoch = -1;
  #retired = new Set<string>();
  #stopping = false;
  #saving = false;
  #opening?: StartMode;
  #suspend?: Promise<ActionOutcome>;
  #stop?: Promise<string | undefined>;
  #toolbarRevision = 0;

  constructor(host: ToolbarHost) {
    this.#host = host;
    this.#state = { phase: 'stopped', toolbarState: 'stopped', owner: crypto.randomUUID(), revision: 0 };
    this.#applyToolbar = createToolbarApplier((state) => host.applyToolbar(toolbarDescriptor(state)));
  }

  get toolbarState(): ToolbarState {
    return this.#state.toolbarState;
  }

  snapshot(): ControllerSnapshot {
    return { ...this.#state };
  }

  #serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(action);
    this.#queue = result.then(() => {}, () => {});
    return result;
  }

  #broadcast(): void {
    ++this.#state.revision;
    this.#host.broadcastState(this.snapshot());
  }

  async #confirm(state: ToolbarState): Promise<void> {
    this.#state.toolbarState = state;
    this.#broadcast();
    try {
      await this.#applyToolbar({
        toolbarState: state,
        toolbarTitle: toolbarDescriptor(state).title,
        epoch: 1,
        revision: ++this.#toolbarRevision,
      });
    } catch (error) {
      // An icon write cannot undo a durable checkpoint or a confirmed engine start.
      console.error('Toolbar update failed', error);
    }
  }

  #retireHost(): void {
    if (this.#hostId) this.#retired.add(this.#hostId);
    this.#hostId = undefined;
    this.#hostEpoch = -1;
  }

  #acceptHost(id: string, epoch: number): boolean {
    if (this.#retired.has(id) || this.#stopping) return false;
    if (id !== this.#hostId) {
      this.#retireHost();
      this.#hostId = id;
    }
    if (epoch < this.#hostEpoch) return false;
    this.#hostEpoch = epoch;
    return true;
  }

  async onHostPhase(hostId: string, phase: ExtensionLifecyclePhase, epoch: number,
    meta: Notice & { generation?: number; savedAt?: number }): Promise<ToolbarState> {
    const previousEpoch = this.#hostId === hostId ? this.#hostEpoch : -1;
    if (!this.#acceptHost(hostId, epoch)) return this.toolbarState;
    const state = this.#state;
    // Once running, the offscreen owner watches settings changes and reports its latest read.
    if (phase === 'running') state.settingsError = meta.settingsError;
    state.checkpointError = meta.checkpointError;
    state.recoveryError = meta.recoveryError;
    // A crash can overtake the startup reply. Its newer epoch will reject that stale reply.
    if ((this.#saving || this.#opening) && phase !== 'problem') return this.toolbarState;
    // A late phase from this attempt must not undo a newer Stop or clear a refusal warning.
    if (previousEpoch === epoch && (state.phase === phase || state.explicitlyStopped || state.phase === 'restore-pending')) {
      this.#broadcast();
      return this.toolbarState;
    }
    state.phase = phase;
    if (phase === 'problem') state.lastError = 'Engine stopped unexpectedly.';
    if (phase === 'running' || phase === 'suspended') {
      state.generation = meta.generation;
      state.savedAt = meta.savedAt;
      state.lastError = undefined;
    }
    await this.#confirm(nextToolbarState(this.toolbarState, phase));
    return this.toolbarState;
  }

  reconcile(trigger: StartupTrigger): Promise<ReconcileResult> {
    return this.#serialize(async () => {
      const state = this.#state;
      const decision = await this.#decide(trigger).catch((error): { action: 'error' } => {
        console.error('Environment probe failed', error);
        state.phase = 'problem';
        state.lastError = 'Environment unavailable.';
        return { action: 'error' };
      });
      const result: ReconcileResult = {
        ...decision, phase: state.phase, toolbarState: state.toolbarState,
        generation: state.generation, savedAt: state.savedAt, settingsError: state.settingsError,
        error: state.lastError,
      };
      state.lastDecision = result;
      state.lastTrigger = trigger;
      if (decision.action === 'error') {
        result.toolbarState = 'stopped';
        await this.#confirm('stopped');
      } else this.#broadcast();
      return result;
    });
  }

  async #waitForRestore(): Promise<void> {
    const state = this.#state;
    state.phase = 'restore-pending';
    state.explicitlyStopped = state.fallbackAfterRefusal = undefined;
    state.reason = state.message = state.lastError = undefined;
    state.generation = state.savedAt = undefined;
    await this.#confirm('stopped');
  }

  async #decide(trigger: StartupTrigger): Promise<StartupDecision | { action: 'error' }> {
    const state = this.#state;
    if (await this.#host.hasOffscreen()) {
      const live = await this.#host.queryOffscreenPhase();
      if (!live) throw new Error('Offscreen host unavailable.');
      // A failed close can leave a permanently retired document behind. Let Stop finish before replacing it.
      if (live.retired === 'stopping') throw new Error('Stop unconfirmed.');
      if (live.retired === 'stopped') {
        this.#retired.add(live.hostId);
        await this.#host.closeOffscreen();
      } else if (isLiveEnginePhase(live.phase)) {
        await this.onHostPhase(live.hostId, live.phase, live.epoch, { ...live, generation: live.confirmedGeneration });
        return { action: 'attach' };
      }
    } else this.#retireHost();

    // An interrupted replacement can leave only part of the disk. Do not offer Start or Resume from that state.
    let pending: boolean;
    try {
      pending = await this.#host.restorePending();
    } catch (error) {
      console.error('Restore status unavailable', error);
      state.phase = 'problem';
      state.lastError = RESTORE_UNAVAILABLE;
      return { action: 'error' };
    }
    if (pending) {
      await this.#waitForRestore();
      return { action: 'stay-stopped' };
    }

    const [probe, loaded] = await Promise.all([this.#host.probeDurable(), this.#host.loadSettings()]);
    const decision = decideStartup({
      hasLiveEngine: false, trigger, allowAutoResumeOnViewOpen: false, probe,
      settings: loaded.error ? DEFAULT_ENVIRONMENT_SETTINGS : loaded.settings,
    });
    state.settingsError = loaded.error;
    state.explicitlyStopped = probe.explicitlyStopped;
    const { checkpoint } = probe;
    const generation = checkpointGeneration(checkpoint);
    const savedAt = 'savedAt' in checkpoint ? checkpoint.savedAt : undefined;
    const previous = trigger === 'worker-wake' ? await this.#host.previous : state;
    const same = decision.action === 'stay-suspended' && previous?.phase === 'suspended' &&
      previous.generation === generation && previous.savedAt === savedAt && previous.reason === decision.reason;
    state.lastError = same ? previous?.lastError : undefined;
    state.fallbackAfterRefusal = same && checkpoint.status === 'ready' && !!previous?.fallbackAfterRefusal;
    state.generation = generation;
    state.savedAt = savedAt;
    state.reason = decision.action === 'stay-suspended' ? decision.reason : undefined;
    state.message = same ? previous?.message : undefined;
    if (decision.action === 'stay-suspended') state.message ??= decision.message;
    if (state.fallbackAfterRefusal) state.message = filesOnlyWarning('ready');

    if (decision.action === 'start') {
      if (this.#stopping) return { action: 'stay-stopped' };
      state.phase = decision.mode === 'resume' ? 'resuming' : 'starting';
      await this.#confirm(toolbarForDecision(decision, state.toolbarState));
      if (!this.#stopping) await this.#start(decision.mode, generation, true);
    } else {
      state.phase = decision.action === 'stay-suspended' ? 'suspended' : 'stopped';
      await this.#confirm(toolbarForDecision(decision, state.toolbarState));
    }
    return decision;
  }

  #result(error?: string): ActionOutcome {
    const { generation, savedAt } = this.#state;
    return { ok: !error, snapshot: this.snapshot(), generation, savedAt, error };
  }

  async #start(mode: StartMode, expectedGeneration?: number, automatic = false, filesOnly: ResumeRequest['expectedFilesOnly'] = false): Promise<ActionOutcome> {
    const state = this.#state;
    this.#opening = mode;
    state.lastError = undefined;
    state.phase = mode === 'resume' || filesOnly ? 'resuming' : 'starting';
    this.#broadcast();
    try {
      const fallback = filesOnly && !!state.fallbackAfterRefusal;
      const opened = await this.#host.startOffscreen(mode, expectedGeneration, automatic, filesOnly, fallback);
      if (!this.#acceptHost(opened.hostId, opened.epoch)) {
        if (this.#stopping || state.lastError) return this.#result(state.lastError ?? 'Cauldron was stopped.');
        throw new Error('Offscreen host unavailable.');
      }
      if (!opened.ok || opened.phase !== 'running') {
        if (mode === 'resume' && expectedGeneration !== undefined && opened.filesOnlyGeneration === expectedGeneration &&
            state.generation === expectedGeneration) {
          state.fallbackAfterRefusal = true;
          state.reason = 'ready';
          state.phase = 'suspended';
          state.message = filesOnlyWarning('ready');
          await this.#confirm('suspended');
          return this.#result(state.message);
        }
        throw new Error(opened.error ?? 'Engine unavailable.');
      }
      state.fallbackAfterRefusal = false;
      state.phase = 'running';
      state.generation = opened.generation;
      state.savedAt = opened.savedAt;
      state.reason = state.message = undefined;
      state.explicitlyStopped = false;
      // The engine is live now. New host events must win even while Chrome writes the icon.
      this.#opening = undefined;
      await this.#confirm('running');
      return this.#result(state.lastError);
    } catch (error) {
      console.error('Engine startup failed', error);
      // The replacement may have begun after a view received its startup decision.
      if (error instanceof Error && error.message === RESTORE_NEEDS_EDITOR) {
        await this.#waitForRestore();
        return this.#result(RESTORE_NEEDS_EDITOR);
      }
      const resume = mode === 'resume' || !!filesOnly;
      state.phase = resume ? 'suspended' : 'problem';
      if (error instanceof Error && (error.message === RESTORE_BUSY || error.message === RESTORE_UNAVAILABLE)) {
        state.lastError = error.message;
      } else if (resume) {
        // Refresh only after a refusal. A successful Resume already verified the payload under lock.
        try {
          const changed = changedCheckpoint(await this.#host.probeDurable(), expectedGeneration, filesOnly || 'ready');
          if (changed) {
            state.phase = changed.phase;
            state.explicitlyStopped = changed.phase === 'stopped';
            state.fallbackAfterRefusal = false;
            state.reason = changed.reason;
            state.message = changed.message;
            state.generation = changed.generation;
            state.savedAt = changed.savedAt;
            await this.#confirm(changed.phase);
            return this.#result('Checkpoint changed.');
          }
          state.lastError = formatFailureReason(error, 'resume');
        } catch (probeError) {
          console.error('Environment probe failed', probeError);
          state.lastError = 'Checkpoint status unavailable.';
        }
      } else state.lastError = 'Cauldron could not start.';
      await this.#confirm(resume ? 'suspended' : 'stopped');
      return this.#result(state.lastError);
    } finally {
      this.#opening = undefined;
    }
  }

  suspend(): Promise<ActionOutcome> {
    return this.#suspend ??= this.#serialize(async () => {
      const state = this.#state;
      if (this.#stopping || state.phase !== 'running') return this.#result('Cauldron is not running.');
      this.#saving = true;
      state.phase = 'suspending';
      state.lastError = undefined;
      this.#broadcast();
      try {
        const result = await this.#host.suspendOffscreen();
        if (!result.ok || !result.saved) throw new Error(result.error ?? 'Checkpoint failed.');
        let cleanupError = result.saved.cleanupError;
        try {
          await this.#host.closeOffscreen();
          this.#retired.add(result.hostId);
          this.#retireHost();
        } catch (error) {
          // Chrome can reuse this document. Keep its epoch so delayed progress cannot undo Suspend.
          this.#acceptHost(result.hostId, result.epoch);
          cleanupError = [cleanupError, `Host close failed: ${error}`].filter(Boolean).join('\n');
        }
        state.phase = 'suspended';
        state.generation = result.saved.generation;
        state.savedAt = result.saved.savedAt;
        state.reason = 'ready';
        state.checkpointError = undefined;
        state.message = checkpointWarning({ cleanupError });
        await this.#confirm('suspended');
        return this.#result();
      } catch (error) {
        const live = await this.#host.queryOffscreenPhase().catch(() => undefined);
        this.#saving = false;
        if (this.#state.phase === 'problem') return this.#result(this.#state.lastError);
        state.phase = live?.phase === 'running' ? 'running' : 'problem';
        state.lastError = formatFailureReason(error, 'suspend');
        await this.#confirm(state.phase === 'running' ? 'running' : 'stopped');
        return this.#result(state.lastError);
      }
    }).finally(() => { this.#saving = false; this.#suspend = undefined; });
  }

  resume({ expectedGeneration, expectedFilesOnly }: ResumeRequest): Promise<ActionOutcome> {
    // Validate every queued click, including another view's click during a failed restore.
    return this.#serialize(async () => {
      const state = this.#state;
      if (this.#stopping || state.phase !== 'suspended') return this.#result('Cauldron is not suspended.');
      const filesOnly = filesOnlyReason(state);
      if (expectedGeneration !== (state.generation ?? null) || expectedFilesOnly !== filesOnly) {
        if (filesOnly) {
          state.lastError = undefined;
          state.message = filesOnlyWarning(filesOnly);
        }
        this.#broadcast();
        return this.#result('Checkpoint changed.');
      }
      return filesOnly
        ? this.#start('fresh', expectedGeneration ?? undefined, false, filesOnly)
        : this.#start('resume', expectedGeneration ?? undefined);
    });
  }

  startFresh(): Promise<ActionOutcome> {
    return this.#serialize(() => {
      if (this.#stopping || !this.#state.explicitlyStopped || this.#state.phase !== 'stopped') {
        return Promise.resolve(this.#result('Start unavailable.'));
      }
      return this.#start('fresh');
    });
  }

  async #stopHost(): Promise<string | undefined> {
    this.#retireHost();
    let marked = false;
    let warning: string | undefined;
    if (await this.#host.hasOffscreen()) {
      try {
        const result = await this.#host.stopOffscreenExplicit();
        if (!result.ok || !result.marked) throw new Error(result.error ?? 'Stop unconfirmed.');
        marked = true;
      } catch (error) {
        console.error('Offscreen Stop failed', error);
        warning = 'Cauldron stopped with errors.';
      }
      await this.#host.closeOffscreen();
    }
    // An absent or disconnected owner cannot persist Stop. Acquire its folder lock first.
    if (!marked) await this.#host.markExplicitStop(true);
    return warning;
  }

  onExplicitStop(): Promise<string | undefined> {
    if (this.#stop) return this.#stop;
    this.#stopping = true;
    this.#stop = this.#serialize(async () => {
      const state = this.#state;
      let warning: string | undefined;
      try {
        warning = await this.#stopHost();
      } catch (error) {
        state.phase = 'problem';
        state.lastError = 'Stop unconfirmed.';
        await this.#confirm('stopped');
        throw error;
      }
      state.phase = 'stopped';
      state.explicitlyStopped = true;
      state.reason = state.message = state.lastError = undefined;
      state.generation = state.savedAt = undefined;
      state.lastDecision = { action: 'stay-stopped', phase: 'stopped', toolbarState: 'stopped' };
      await this.#confirm('stopped');
      return warning;
    }).finally(() => {
      this.#stopping = false;
      this.#stop = undefined;
    });
    return this.#stop;
  }
}
