import type { ControllerSnapshot } from './background-controller.ts';
import type { DurableCheckpointProbe } from './toolbar-state.ts';

export interface ResumeRequest {
  expectedGeneration: number | null;
  // A reclassification can change the consequence even at the same generation.
  expectedFilesOnly: DurableCheckpointProbe['status'] | false;
}

export function filesOnlyReason(state: ControllerSnapshot): ResumeRequest['expectedFilesOnly'] {
  if (state.fallbackAfterRefusal) return 'ready';
  switch (state.reason) {
    case 'disk-newer':
    case 'damaged':
    case 'incompatible':
      return state.reason;
    case 'no-checkpoint':
      return 'none';
    default:
      return false;
  }
}
