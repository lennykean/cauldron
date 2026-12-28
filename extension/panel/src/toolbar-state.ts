// Extension toolbar icon/title mapping and thin re-exports of the shared Suspend startup policy.
// All startup decision rules and toolbar titles live in editor/web/suspend-policy.ts (single source).

import {
  TOOLBAR_TITLES,
  createToolbarApplier,
  decideStartup,
  type DurableCheckpointProbe,
  type DurableStateProbe,
  type StartMode,
  type StartupDecision,
  type StartupTrigger,
  type SuspendReason,
  type ToolbarState,
} from '../../../editor/web/suspend-policy.ts';

export {
  TOOLBAR_TITLES,
  createToolbarApplier,
  decideStartup,
  type DurableCheckpointProbe,
  type DurableStateProbe,
  type StartMode,
  type StartupDecision,
  type StartupTrigger,
  type SuspendReason,
  type ToolbarState,
};

/** Runtime phases reported by the offscreen engine host or derived from the shared lifecycle controller. */
export type ExtensionLifecyclePhase =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'suspending'
  | 'suspended'
  | 'resuming'
  | 'problem';

export interface ToolbarDescriptor {
  state: ToolbarState;
  title: string;
  iconPaths: Record<'16' | '32' | '48' | '128', string>;
}

/**
 * Keeps the prior confirmed toolbar state while a transition ('starting', 'suspending', 'resuming')
 * is in flight so the icon never claims Running before live or Suspended before a durable commit.
 */
export function nextToolbarState(previous: ToolbarState, phase: ExtensionLifecyclePhase): ToolbarState {
  // A new worker has no prior icon. Each live transition tells us which state the host left.
  if (phase === 'running' || phase === 'suspending') return 'running';
  if (phase === 'suspended' || phase === 'resuming') return 'suspended';
  if (phase === 'stopped' || phase === 'problem') return 'stopped';
  return previous;
}

/** True only when the offscreen host actually has an active/in-flight engine rather than idle/stopped. */
export function isLiveEnginePhase(phase: ExtensionLifecyclePhase | undefined): boolean {
  return phase === 'running' || phase === 'starting' || phase === 'resuming' || phase === 'suspending';
}

export function toolbarDescriptor(state: ToolbarState): ToolbarDescriptor {
  return {
    state,
    title: TOOLBAR_TITLES[state],
    iconPaths: {
      '16': `icons/${state}-16.png`,
      '32': `icons/${state}-32.png`,
      '48': `icons/${state}-48.png`,
      '128': `icons/${state}-128.png`,
    },
  };
}

/** Maps a shared StartupDecision to the immediate confirmed toolbar state before any async start completes. */
export function toolbarForDecision(
  decision: StartupDecision,
  previous: ToolbarState,
  livePhase?: ExtensionLifecyclePhase,
): ToolbarState {
  if (decision.action === 'attach') {
    return livePhase ? nextToolbarState(previous, livePhase) : previous;
  }
  if (decision.action === 'stay-stopped') return 'stopped';
  if (decision.action === 'stay-suspended') return 'suspended';
  // Hold prior confirmed state ('stopped' for fresh cold start, 'suspended' for resume) until live engine confirms Running.
  return decision.mode === 'resume' ? 'suspended' : 'stopped';
}
