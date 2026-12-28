import { Cell } from '../../model/cell.ts';
import type { BridgeTarget, Questions } from '../../protocol.ts';

type Request = Questions['bridgeInstaller'];
interface Installer {
  phase: 'idle' | 'loading' | 'unavailable' | 'ready' | 'requesting' | 'failed' | 'requested';
  targets: BridgeTarget[];
  target?: BridgeTarget;
  preferred?: BridgeTarget;
}

export function bridgeInstaller(ask: (request: Request['with']) => Promise<Request['answer'] | undefined>) {
  const state = new Cell<Installer>({ phase: 'idle', targets: [] });

  async function load() {
    const { phase } = state.get();
    if (phase !== 'idle' && phase !== 'unavailable') return;
    state.set({ phase: 'loading', targets: [] });
    const answer = await ask({}).catch(() => undefined);
    if (!answer?.targets?.length) return state.set({ phase: 'unavailable', targets: [] });
    const { targets, preferred } = answer;
    const target = preferred && targets.includes(preferred) ? preferred : undefined;
    state.set({ phase: 'ready', targets, preferred, target });
  }

  function select(target: BridgeTarget) {
    const current = state.get();
    if (current.phase !== 'requesting' && current.targets.includes(target)) {
      state.set({ ...current, phase: 'ready', target });
    }
  }

  /** Only a request for this machine can change the launch path. It says nothing about installation. */
  async function download() {
    const current = state.get();
    if (!current.target || current.phase === 'requesting') return false;
    state.set({ ...current, phase: 'requesting' });
    const answer = await ask({ download: current.target }).catch(() => undefined);
    const accepted = answer?.result === 'downloaded';
    state.set({ ...current, phase: accepted ? 'requested' : 'failed' });
    return accepted && current.target === current.preferred;
  }

  return { state, load, select, download };
}
