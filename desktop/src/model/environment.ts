import type { Machine, MachineLimits, MachineSpace } from '@cauldron/api-client';
import { checkSize, diskLimit, diskLimitGB, readSize } from '../../../extension/container-tools/src/room-words.ts';
import type { BrowserExtensionStatus, Questions } from '../protocol.ts';
import { Cell } from './cell.ts';
import { bytes, memory as memorySize, memoryOf, spaceOf } from './format.ts';

function usage({ used, total }: { used: string; total: string }, amount: number, format: (value: number) => string): string {
  // A small project can round down to 0.0 GB on a larger disk.
  return `${amount > 0 && used === '0.0' ? format(amount) : used} of ${total}`;
}

// Sample totals describe the guest even when the engine enforces no budget.
export function resourceUsage(picture?: { cpu: number; machine: Pick<Machine, 'cpus' | 'memory'> }, limits?: MachineLimits | null) {
  if (!picture) return;
  const { cpu, machine: { memory: { used } } } = picture;
  const cores = cpu > 0 && cpu < 0.05 ? '<0.1' : cpu.toFixed(1);
  if (!limits || limits.configured === false) {
    return { cpu: `${cores} ${cores === '1.0' ? 'core' : 'cores'}`, memory: used ? memorySize(used) : '0 B' };
  }
  return {
    cpu: `${cores} of ${limits.cpus}`,
    memory: usage(memoryOf(used, limits.memory), used, memorySize),
  };
}

export function storageUsage(space: MachineSpace | null | undefined, saveEverything: boolean) {
  if (!space) return;
  const size = diskLimit(space);
  return {
    amount: size ? usage(spaceOf(space.used, size), space.used, bytes) : bytes(space.used),
    backup: saveEverything && !space.deletion,
  };
}

/** A focus check must not replace the result of a later click or race a download in progress. */
export function browserExtensionChecks(ask: (about: Questions['browserExtension']['with']) => Promise<BrowserExtensionStatus | undefined>) {
  const state = new Cell<{ status?: BrowserExtensionStatus; downloading: boolean }>({ downloading: false });
  let latest = 0;

  async function check(about: Questions['browserExtension']['with']) {
    const current = state.get();
    if (current.downloading) return;
    const id = ++latest;
    if (about.download) state.set({ ...current, downloading: true });
    const status = await ask(about).catch(() => undefined);
    if (id === latest) state.set({ status: status ?? 'unavailable', downloading: false });
  }

  return { state, refresh: () => check({}), download: () => check({ download: true }) };
}

const MiB = 1024 ** 2;

interface LimitEdits {
  enabled?: boolean;
  text?: string;
}

export interface DiskEdits extends LimitEdits {
  // Keep "5.0" while typing "5.05", but only while the saved limit is still 5.
  matching?: { size: number; text: string };
}

export interface MachineEdits extends LimitEdits {
  cores?: number;
}

// Reverted or externally matched fields follow later changes from other
// windows. A reset has no saved values, even if its sample happens to match.
export function pendingLimits(current: MachineLimits, edits: MachineEdits): MachineEdits {
  if (current.configured === false) return edits.enabled === false ? {} : edits;
  const pending = { ...edits };
  if (edits.enabled) delete pending.enabled;
  if (edits.cores === current.cpus) delete pending.cores;
  if (edits.text !== undefined && !limitDraft(current, { text: edits.text }).changed) delete pending.text;
  return pending;
}

export function pendingDisk(disk: MachineSpace, edits: DiskEdits): DiskEdits {
  const { changed, next, value } = diskDraft(disk, edits);
  if (!changed) {
    if (next !== undefined && value !== diskLimitGB(disk)) return { matching: { size: next, text: value } };
    return {};
  }
  if (diskLimit(disk) !== undefined && edits.enabled) return { text: edits.text };
  return { enabled: edits.enabled, text: edits.text };
}

export function limitDraft(current: MachineLimits, edits: MachineEdits = {}) {
  const { text, cores = current.cpus } = edits;
  // An input edit keeps its group open across a reset in another window.
  const configured = current.configured !== false;
  const enabled = edits.enabled ?? (configured || text !== undefined || edits.cores !== undefined);
  const memory = text === undefined ? current.memory : Number(text) * MiB;
  const next = enabled ? { cpus: cores, memory } : undefined;
  const problem = enabled && text !== undefined && (!/^\d+$/.test(text) || memory < 1024 * MiB || memory > 4096 * MiB)
    ? '1024–4096 MiB' : undefined;
  const changed = enabled !== configured || !!problem || (enabled && (current.cpus !== cores || current.memory !== memory));
  return { enabled, next, changed, value: text ?? String(current.memory / MiB), problem };
}

/** A stream sample can arrive late, or restore exactly the policy from before a write. */
export function diskAt(disk: MachineSpace, time: number, applied?: { space: MachineSpace; time: number }) {
  return applied && time <= applied.time ? applied.space : disk;
}

export function diskDraft(disk: MachineSpace, edits: DiskEdits = {}) {
  const current = diskLimit(disk);
  const enabled = edits.enabled ?? (current !== undefined || edits.text !== undefined);
  const matching = edits.matching && edits.matching.size === current ? edits.matching.text : undefined;
  const value = edits.text ?? matching ?? diskLimitGB(disk);
  const size = enabled && /^\s*\d+(?:[.,]\d{1,9})?\s*$/.test(value) ? readSize(value) : undefined;
  const next = size === undefined ? undefined : Math.round(size);
  const problem = !enabled ? undefined : !Number.isSafeInteger(next) ? 'Invalid disk size.' : checkSize(value, disk).problem;
  const note = next !== undefined && disk.most != null && next > disk.most ? `Browser quota ≈ ${bytes(disk.most)}` : undefined;
  return { enabled, next, changed: enabled !== (current !== undefined) || next !== current, value, problem, note };
}
