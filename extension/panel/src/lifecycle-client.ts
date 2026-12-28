// Panel and editor use the same state, and one modal per top-level document.
import { browser } from 'wxt/browser';
import { filesOnlyWarning } from '../../../editor/web/suspend-policy.ts';
import { SuspendedOverlay, type OverlayPhase } from '../../../editor/web/suspend-overlay.ts';
import type { EditorResume } from '../../../editor/web/editor-resume.ts';
import type { ActionOutcome, ControllerSnapshot } from './background-controller.ts';
import { reconcile } from './engine.ts';
import { openTab } from './open-tab.ts';
import { LIFECYCLE_CHANNEL } from './environment.ts';
import { filesOnlyReason, type ResumeRequest } from './resume.ts';
import './lifecycle.css';

export type ExtensionLifecycleState = ControllerSnapshot;

export function isOverlayPhase(phase?: ExtensionLifecycleState['phase']): phase is OverlayPhase {
  return phase === 'suspending' || phase === 'suspended' || phase === 'resuming';
}

async function request(...args: [type: 'cauldron:suspend' | 'cauldron:start-fresh'] | [type: 'cauldron:resume', intent: ResumeRequest]): Promise<ActionOutcome> {
  const [type, intent] = args;
  const res = await browser.runtime.sendMessage({ type, ...intent }) as ActionOutcome | undefined;
  if (!res || typeof res.ok !== 'boolean') throw new Error('Background service unavailable.');
  return res;
}

export async function requestSuspend(): Promise<void> {
  const result = await request('cauldron:suspend');
  if (!result.ok) throw new Error(result.error ?? 'Checkpoint failed.');
}

export function subscribeLifecycleState(listener: (state: ExtensionLifecycleState) => void): () => void {
  let last: ExtensionLifecycleState | undefined;
  let disposed = false;
  const retired = new Set<string>();
  const channel = new BroadcastChannel(LIFECYCLE_CHANNEL);
  const receive = (state: ExtensionLifecycleState) => {
    if (disposed || retired.has(state.owner)) return;
    if (last?.owner === state.owner && state.revision <= last.revision) return;
    if (last && last.owner !== state.owner) retired.add(last.owner);
    last = state;
    listener(state);
  };
  channel.onmessage = ({ data }) => {
    if (data?.type === 'cauldron:lifecycle-state' && data.snapshot) receive(data.snapshot);
  };
  // Subscribe before requesting initial state, so a live transition cannot be lost.
  void browser.runtime.sendMessage({ type: 'cauldron:get-state' }).then((answer: unknown) => {
    const result = answer as ({ ok?: boolean } & ExtensionLifecycleState) | undefined;
    if (last) return;
    if (!result?.ok) throw new Error('Environment state unavailable.');
    receive(result);
  }).catch((error: unknown) => {
    console.error('Environment state unavailable', error);
    if (!last) receive({
      owner: crypto.randomUUID(), revision: 0, phase: 'problem', toolbarState: 'stopped', lastError: 'Environment unavailable.',
    });
  });
  return () => {
    disposed = true;
    channel.close();
  };
}

export function attachExtensionLifecycleOverlay(
  onState: (state: ExtensionLifecycleState) => void,
  targets?: () => readonly HTMLElement[],
  editors?: EditorResume,
): () => void {
  let last: ExtensionLifecycleState | undefined;
  let stopped: HTMLDialogElement | undefined;
  let displayed: ResumeRequest | undefined;
  const overlay = new SuspendedOverlay({
    targets,
    onResume() {
      if (last?.phase === 'problem') {
        const clicked = last;
        overlay.show({ phase: 'starting' });
        void reconcile().catch((error) => {
          console.error('Environment retry failed', error);
          if (last === clicked) overlay.show({ phase: 'unavailable', error: 'Start failed.' });
        });
        return;
      }
      if (last?.phase !== 'suspended' || !displayed) return;
      const clicked = last;
      const intent = displayed;
      displayed = undefined;
      overlay.show({ phase: 'resuming' });
      void request('cauldron:resume', intent).then((result) => {
        // A newer broadcast already redrew the dialog. Never cover its warning with a late error.
        if (last !== clicked) return;
        if (result.snapshot) apply(result.snapshot);
        else showSuspended(clicked, result.error ?? 'Resume unconfirmed.');
      }).catch(() => {
        if (last === clicked) showSuspended(clicked, 'Resume unconfirmed.');
      });
    },
  });

  function showSuspended(state: ExtensionLifecycleState, error?: string): void {
    const failure = error ?? state.lastError;
    const warning = failure ? false : filesOnlyReason(state);
    overlay.show({ phase: 'suspended', error: warning ? filesOnlyWarning(warning) : failure ?? state.message ?? state.settingsError });
    displayed = { expectedGeneration: state.generation ?? null, expectedFilesOnly: warning };
  }

  function showStopped(restore: boolean): void {
    if (stopped) return;
    stopped = document.createElement('dialog');
    stopped.id = 'cauldron-explicit-stopped';
    stopped.setAttribute('aria-labelledby', 'cauldron-stopped-title');
    stopped.addEventListener('cancel', (event) => event.preventDefault());
    const title = document.createElement('h2');
    title.id = 'cauldron-stopped-title';
    title.setAttribute('aria-live', 'polite');
    const heading = restore ? 'Restore pending' : 'Stopped';
    title.textContent = heading;
    const start = document.createElement('button');
    start.type = 'button';
    start.textContent = restore ? 'Continue Restore' : 'Start';
    start.onclick = async () => {
      start.disabled = true;
      title.textContent = heading;
      try {
        if (restore) {
          await openTab('everything.html');
          return;
        }
        const result = await request('cauldron:start-fresh');
        if (!result.ok) throw new Error(result.error);
      } catch (error) {
        console.error(restore ? 'Restore page unavailable' : 'Start failed', error);
        title.textContent = restore ? 'Restore page unavailable.' : 'Start failed.';
      } finally {
        start.disabled = false;
      }
    };
    stopped.append(title, start);
    document.documentElement.append(stopped);
    stopped.showModal();
  }

  function apply(state: ExtensionLifecycleState): void {
    displayed = undefined;
    const changed = last?.phase !== state.phase;
    last = state;
    onState(state);
    const deferred = editors?.deferClose(state.phase, overlay);
    const restore = state.phase === 'restore-pending';
    const showStart = state.phase === 'stopped' && state.explicitlyStopped;
    if (stopped && (changed || !(restore || showStart))) {
      stopped.close();
      stopped.remove();
      stopped = undefined;
    }
    // The panel has its own retry action. The editor may still be waiting for its first engine.
    if (!targets && state.phase === 'problem') {
      overlay.show({ phase: 'unavailable', error: state.lastError });
    } else if (state.phase === 'suspended') {
      showSuspended(state);
    } else if (isOverlayPhase(state.phase)) {
      overlay.show({ phase: state.phase });
    } else {
      if (!deferred) overlay.close();
      if (restore || showStart) showStopped(restore);
    }
  }

  const unsubscribe = subscribeLifecycleState(apply);
  return () => {
    last = undefined;
    unsubscribe();
    editors?.cancel();
    overlay.close();
    stopped?.close();
    stopped?.remove();
  };
}
