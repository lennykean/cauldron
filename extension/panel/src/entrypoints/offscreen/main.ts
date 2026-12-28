// Chrome keeps this page when the panel and all editor tabs close.
// Only an explicit startup decision from background.ts may open the engine.
import { browser } from 'wxt/browser';
import { DockerClient, MessageConnection, messagePortChannel } from '@cauldron/api-client';
import { Cauldron } from '../../../../../core/web/cauldron.ts';
import { checkpointBackups, prepareEditorRecovery } from '../../../../../editor/web/checkpoint-backups.ts';
import { watchEnvironmentSettings } from '../../../../../editor/web/environment-settings.ts';
import { checkpointWarning, formatFailureReason } from '../../../../../editor/web/suspend-policy.ts';
import { currentBuild } from '../../../../../editor/web/version.ts';
import type { Message } from '../../../../../editor/web/windows.ts';
import windowsUrl from '../../../../../editor/web/windows.ts?worker&url';
import { forwardToServiceWorker } from '../../../../../scry/src/extension/forward.ts';
import { markStopUnderLock, outsideRestore, RestoreBlocked } from '../../engine-lock.ts';
import { FOLDER, loadSettings } from '../../environment.ts';
import { OffscreenEngineManager, type ManagedCauldron } from '../../offscreen-host.ts';
import type { ResumeRequest } from '../../resume.ts';
import type { StartMode } from '../../toolbar-state.ts';

forwardToServiceWorker();

const url = new URL(windowsUrl, location.href);
const build = currentBuild();
if (build) url.searchParams.set('build', build);
const windows = new SharedWorker(url, { type: 'module', name: FOLDER }).port;
const machineBase = new URL('/machine/', location.href).href;
let attached: ManagedCauldron | undefined;
let unwatch: (() => void) | undefined;
let settingsError: string | undefined;
let checkpointError: string | undefined;
let recoveryError: string | undefined;

windows.onmessage = ({ data, ports: [port] }: MessageEvent<Message>) => {
  if (data.type === 'connect' && port) {
    if (attached) void attached.accept(data.name, port, { canAnswer: data.canAnswer }).catch(() => port.close());
    else port.close();
  }
};

function publishNotices(): void {
  if (attached) {
    void browser.runtime.sendMessage({ type: 'cauldron:host-phase', ...manager.queryPhase(), settingsError, checkpointError, recoveryError });
  }
}

function reportCheckpoint(error?: string): void {
  if (error === checkpointError) return;
  checkpointError = error;
  publishNotices();
}

function scheduleCheckpoints(engine: ManagedCauldron): () => void {
  let revision = 0;
  const refresh = async () => {
    const requested = ++revision;
    const { settings, error } = await loadSettings();
    if (requested !== revision || attached !== engine) return;
    engine.configureCheckpoints({
      enabled: settings.automaticCheckpoints && !error,
      intervalMs: settings.checkpointIntervalMinutes * 60_000,
    });
    if (settingsError !== error) {
      settingsError = error;
      publishNotices();
    }
    if (!error && !settings.automaticCheckpoints) reportCheckpoint();
  };
  const stop = watchEnvironmentSettings(FOLDER, () => void refresh());
  void refresh();
  return stop;
}

const manager = new OffscreenEngineManager({
  openCauldron(options) {
    return Cauldron.open({
      parts: 'machine',
      folder: FOLDER,
      base: machineBase,
      ...options,
      withEditorBackups: checkpointBackups(FOLDER),
      onCheckpoint: (saved) => reportCheckpoint(checkpointWarning(saved)),
      onCheckpointError: (error) => reportCheckpoint(formatFailureReason(error, 'suspend')),
    });
  },
  async beforeAttach(engine, outcome) {
    // Use an independent port for this attempt. Ordinary clients stay queued until recovery finishes.
    const { port, disconnect } = await engine.connect();
    try {
      await new DockerClient(new MessageConnection(messagePortChannel(port))).info();
    } finally {
      disconnect();
    }
    if (outcome.kind === 'resumed') {
      try {
        await prepareEditorRecovery(FOLDER, outcome);
      } catch (error) {
        console.error('Editor recovery failed', error);
        recoveryError = 'Editor recovery failed.';
      }
    }
  },
  publishPhase(hostId, phase, epoch, meta) {
    void browser.runtime.sendMessage({ type: 'cauldron:host-phase', hostId, phase, epoch, ...meta, settingsError, checkpointError, recoveryError });
  },
  markExplicitStopUnderLock: () => markStopUnderLock(true),
  onEngineAttached(engine) {
    attached = engine;
    unwatch = scheduleCheckpoints(engine);
    windows.postMessage({ type: 'engine' } satisfies Message);
  },
  onEngineDetached() {
    unwatch?.();
    unwatch = undefined;
    attached = undefined;
    settingsError = checkpointError = recoveryError = undefined;
  },
});

type OffscreenMessage =
  | { type: 'cauldron:query-host-phase' }
  | { type: 'cauldron:start-engine'; mode: StartMode; expectedGeneration?: number; automatic: boolean; filesOnly: ResumeRequest['expectedFilesOnly']; fallbackAfterRefusal: boolean }
  | { type: 'cauldron:suspend-engine' }
  | { type: 'cauldron:stop-explicit' };

browser.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  const msg = message as OffscreenMessage | undefined;
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.type === 'cauldron:query-host-phase') {
    sendResponse({ ...manager.queryPhase(), settingsError, checkpointError, recoveryError });
    return false;
  }
  let answer: Promise<unknown>;
  switch (msg.type) {
    case 'cauldron:start-engine':
      answer = outsideRestore(() => manager.start(msg.mode, msg.expectedGeneration, msg.automatic, msg.filesOnly, msg.fallbackAfterRefusal));
      break;
    case 'cauldron:suspend-engine':
      answer = manager.suspend();
      break;
    case 'cauldron:stop-explicit':
      answer = manager.stopExplicit();
      break;
    default:
      return undefined;
  }
  void answer.then(sendResponse, (error: unknown) => {
    console.error('Offscreen action failed', error);
    const reason = error instanceof RestoreBlocked ? error.message : 'Engine unavailable.';
    sendResponse({ ...manager.queryPhase(), ok: false, marked: false, error: reason });
  });
  return true;
});
