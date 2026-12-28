// Only the window holding the engine lock probes storage or starts a machine. Its SharedWorker
// keeps the last confirmed state for newly opened windows, even while no engine is attached.
import { probeDurableState, type CauldronEvents, type DurableProbe } from '../../core/web/cauldron.ts';
import { stopAfterFailedStart } from '../../core/web/startup.ts';
import { checkpointBackups, prepareEditorRecovery } from './checkpoint-backups.ts';
import type { EngineOptions, EngineSession } from './engine.ts';
import {
  createEnvironmentSettingsBridge,
  DEFAULT_ENVIRONMENT_SETTINGS,
  type EnvironmentSettingsBridge,
  watchEnvironmentSettings,
} from './environment-settings.ts';
import { changedCheckpoint, checkpointGeneration, checkpointWarning, decideStartup, filesOnlyWarning, formatFailureReason, type StartMode } from './suspend-policy.ts';
import type { Message, WindowState } from './windows.ts';

type Open = (options: EngineOptions & CauldronEvents) => EngineSession;

export class SuspendController {
  readonly #options: EngineOptions;
  readonly #windows: MessagePort;
  readonly #open: Open;
  readonly #settings: EnvironmentSettingsBridge;
  #state: WindowState = { phase: 'starting' };
  #current?: EngineSession;
  #scheduleRead = 0;

  constructor(options: EngineOptions, windows: MessagePort, open: Open) {
    this.#options = options;
    this.#windows = windows;
    this.#open = open;
    this.#settings = createEnvironmentSettingsBridge(options.folder, { fullCheckpoints: true });
    watchEnvironmentSettings(options.folder, () => void this.#configure());
    windows.onmessage = (event: MessageEvent<Message>) => {
      const { data, ports } = event;
      if (data.type === 'initialize') void this.#initialize(data.previous);
      else if (data.type === 'resume' && data.actionId && data.actionId === this.#state.actionId) {
        if (this.#state.phase === 'unavailable') void this.#initialize(this.#state);
        else if (this.#state.phase === 'stopped') void this.#start('fresh', false);
        else if (this.#state.phase === 'suspended') void this.#resume();
      } else if (data.type === 'suspend') {
        void this.#suspend().then((message) => {
          ports[0]?.postMessage(message);
          ports[0]?.close();
        });
      } else this.#current?.receive(event);
    };
    windows.postMessage({ type: 'manage' } satisfies Message);
  }

  #publish(state: WindowState): void {
    // Another tab's delayed click must never confirm a newer warning.
    this.#state = { ...state, actionId: crypto.randomUUID() };
    this.#windows.postMessage({ type: 'state', state: this.#state } satisfies Message);
  }

  #probe(): Promise<DurableProbe> {
    return probeDurableState(this.#options.folder, { base: this.#options.base, verifyPayload: true });
  }

  async #initialize(previous?: WindowState): Promise<void> {
    this.#publish({ phase: 'starting' });
    try {
      const [probe, saved] = await Promise.all([this.#probe(), this.#settings.read()]);
      const decision = decideStartup({
        hasLiveEngine: false, trigger: 'view-open', probe,
        // A new owner in this SharedWorker is a handoff, never an automatic startup.
        allowAutoResumeOnViewOpen: !previous,
        settings: saved.checkpoints?.settings ?? DEFAULT_ENVIRONMENT_SETTINGS,
      });
      if (decision.action === 'stay-stopped') return this.#publish({ phase: 'stopped' });
      const checkpoint = probe.checkpoint;
      const generation = checkpointGeneration(checkpoint);
      if (decision.action === 'stay-suspended') {
        const filesOnly = checkpoint.status === 'ready' ? undefined : checkpoint.status;
        return this.#publish({ phase: 'suspended', generation, filesOnly, message: decision.message ?? saved.error });
      }
      if (decision.action === 'start') await this.#start(decision.mode, true, generation);
    } catch {
      this.#publish({ phase: 'unavailable', message: 'Checkpoint status unavailable.' });
    }
  }

  async #resume(): Promise<void> {
    const previous = this.#state;
    this.#publish({ phase: 'resuming' });
    try {
      const changed = changedCheckpoint(await this.#probe(), previous.generation, previous.filesOnly ?? 'ready');
      if (changed) return this.#publish(changed);
      await this.#start(previous.filesOnly ? 'fresh' : 'resume', false, previous.generation, previous.filesOnly);
    } catch {
      this.#publish({ ...previous, filesOnly: undefined, message: 'Checkpoint status unavailable.' });
    }
  }

  async #start(mode: StartMode, automatic: boolean, generation?: number, filesOnly?: WindowState['filesOnly']): Promise<void> {
    const resume = mode === 'resume' || !!filesOnly;
    this.#publish({ phase: resume ? 'resuming' : 'starting', generation });
    let refused = false;
    let session: EngineSession | undefined;
    try {
      const { folder } = this.#options;
      session = this.#open({
        ...this.#options,
        startMode: mode, automatic, filesOnly, fallbackAfterRefusal: filesOnly === 'ready', expectedGeneration: generation,
        withEditorBackups: this.#options.withEditorBackups ?? checkpointBackups(folder),
        onBroken: () => {
          if (!session || this.#current !== session) return;
          this.#current = undefined;
          session.close();
          this.#publish({ phase: 'unavailable', message: 'Engine stopped unexpectedly.' });
        },
        onCheckpointError: (error) => {
          if (session && this.#current === session && this.#state.phase === 'running') {
            this.#publish({ phase: 'running', message: formatFailureReason(error, 'suspend') });
          }
        },
        onCheckpoint: (saved) => {
          if (session && this.#current === session && this.#state.phase === 'running') {
            this.#publish({ phase: 'running', generation: saved.generation, message: checkpointWarning(saved) });
          }
        },
      });
      this.#current = session;
      const { cauldron } = session;
      const outcome = await cauldron.outcome;
      refused = mode === 'resume' && outcome.kind === 'failed' && generation !== undefined && outcome.filesOnlyGeneration === generation;
      await cauldron.ready;
      if (mode === 'resume' && (outcome.kind !== 'resumed' || outcome.generation !== generation)) {
        throw new Error('Checkpoint mismatch.');
      }
      let message: string | undefined;
      try {
        await prepareEditorRecovery(folder, outcome);
      } catch {
        // Engine startup has already committed. Preserve the working engine and the original drafts.
        message = 'Editor recovery failed.';
      }
      if (this.#current !== session) return;
      this.#windows.postMessage({ type: 'engine' } satisfies Message);
      this.#publish({ phase: 'running', generation: outcome.kind === 'resumed' ? outcome.generation : undefined, message });
      void this.#configure();
    } catch (error) {
      if (session && this.#current !== session) return;
      this.#current = undefined;
      session?.close();
      if (session) stopAfterFailedStart(session.cauldron, error);
      if (refused) this.#publish({ phase: 'suspended', generation, filesOnly: 'ready', message: filesOnlyWarning('ready') });
      else if (resume) {
        // The folder can change between the displayed choice and acquiring the lock.
        try {
          const changed = changedCheckpoint(await this.#probe(), generation, filesOnly ?? 'ready');
          if (changed) return this.#publish(changed);
        } catch {
          return this.#publish({ phase: 'suspended', generation, message: 'Checkpoint status unavailable.' });
        }
        this.#publish({ phase: 'suspended', generation, message: formatFailureReason(error, 'resume') });
      } else this.#publish({ phase: automatic ? 'unavailable' : 'stopped', message: 'Engine start failed.' });
    }
  }

  async #configure(): Promise<void> {
    const session = this.#current;
    if (!session || this.#state.phase !== 'running') return;
    const read = ++this.#scheduleRead;
    const saved = await this.#settings.read();
    if (this.#current !== session || read !== this.#scheduleRead || this.#state.phase !== 'running') return;
    const settings = saved.checkpoints?.settings ?? DEFAULT_ENVIRONMENT_SETTINGS;
    session.cauldron.configureCheckpoints({
      enabled: settings.automaticCheckpoints,
      intervalMs: settings.checkpointIntervalMinutes * 60_000,
    });
    if (saved.error) this.#publish({ ...this.#state, message: saved.error });
  }

  async #suspend(): Promise<string | undefined> {
    const session = this.#current;
    if (!session || this.#state.phase !== 'running') return 'Engine unavailable.';
    this.#publish({ phase: 'suspending' });
    try {
      const saved = await session.cauldron.suspend();
      if (this.#current !== session) return 'Engine unavailable.';
      this.#current = undefined;
      session.close();
      this.#publish({ phase: 'suspended', generation: saved.generation, message: checkpointWarning(saved) });
      return undefined;
    } catch (error) {
      if (this.#current === session) {
        this.#publish({ phase: 'running' });
        void this.#configure();
      }
      return formatFailureReason(error, 'suspend');
    }
  }
}
