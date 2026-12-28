// Monotonic snapshot ordering for AgentsSection across normal versions and recovery epoch transitions.
// Requires a real monotonic sequence (seq) for cross-epoch ordering; an ambiguous epoch mismatch
// without seq triggers at most one bounded authoritative reread (never an infinite reread loop).

export interface AgentSnapshotCursor {
  version: number;
  seq?: number;
  epoch?: string;
}

export type SnapshotDecision = 'apply' | 'ignore' | 'reread';

export interface SnapshotSyncState {
  cursor?: AgentSnapshotCursor;
  rereadRequested: boolean;
}

export function createSnapshotSyncState(): SnapshotSyncState {
  return { rereadRequested: false };
}

export function classifyAgentSnapshot(
  current: AgentSnapshotCursor | undefined,
  incoming: AgentSnapshotCursor,
): SnapshotDecision {
  if (!current) return 'apply';

  if (current.seq !== undefined && incoming.seq !== undefined) {
    return incoming.seq >= current.seq ? 'apply' : 'ignore';
  }

  // One snapshot carries a store sequence and the other does not -> order is ambiguous; reread.
  if (current.seq !== undefined || incoming.seq !== undefined) {
    return 'reread';
  }

  // Without a monotonic sequence, any epoch mismatch (or missing epoch on one side) is ambiguous.
  if (current.epoch !== incoming.epoch) {
    return 'reread';
  }

  return incoming.version >= current.version ? 'apply' : 'ignore';
}

/**
 * Bounded snapshot transition guard: allows at most one authoritative reread per ambiguous
 * episode, preventing an infinite loop if the reread itself also returns an ambiguous snapshot.
 * Resets once a cleanly ordered snapshot applies.
 */
export function resolveSnapshotSync(
  state: SnapshotSyncState,
  incoming: AgentSnapshotCursor,
  options?: { fromReread?: boolean },
): { decision: SnapshotDecision; nextState: SnapshotSyncState } {
  const raw = classifyAgentSnapshot(state.cursor, incoming);
  if (raw === 'apply') {
    return { decision: 'apply', nextState: { cursor: incoming, rereadRequested: false } };
  }
  if (raw === 'ignore') {
    return { decision: 'ignore', nextState: state };
  }
  if (state.rereadRequested || options?.fromReread) {
    return { decision: 'ignore', nextState: { ...state, rereadRequested: true } };
  }
  return { decision: 'reread', nextState: { ...state, rereadRequested: true } };
}

export function shouldApplyAgentSnapshot(
  current: AgentSnapshotCursor | undefined,
  incoming: AgentSnapshotCursor,
): boolean {
  return classifyAgentSnapshot(current, incoming) === 'apply';
}
