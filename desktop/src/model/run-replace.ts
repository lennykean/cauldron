// Keep the old container, including its writable layer. Volumes are still shared.

import { ApiError, type ContainerDetails, type ContainerSummary, type DockerClient } from '@cauldron/api-client';
import { messageOf, nameOf } from '@cauldron/shared';
import { startAttached, TerminalStartFailure, type TerminalStart } from './run-attach.ts';
import type { RunOptions } from './run-options.ts';
import { orderOf } from './run-plan.ts';

/** Two racing replacements of the same container must ask for the same backup name. */
export const backupName = (name: string, id: string) => `${name}-old-${id.slice(0, 12)}`;

export interface DuplicateSource {
  id: string;
  name: string;
}

/** A restored draft must never follow a reused name. Legacy drafts can still use a full ID. */
export function sourceOfDuplicate(containers: Pick<ContainerSummary, 'Id' | 'Names'>[], container?: string, saved?: { duplicateOf?: DuplicateSource }): DuplicateSource | undefined {
  if (!container) return undefined;
  const source = saved?.duplicateOf;
  if (source && source.id && (container === source.id || container === source.name)) return source;
  const found = containers.find(({ Id }) => container === Id) ?? (!saved && containers.find((each) => container === nameOf(each)));
  return found ? { id: found.Id, name: nameOf(found) } : undefined;
}

/** After a possible change, require an explicit new choice before another attempt. */
export class ReplacementError extends Error {}

function inactive({ State }: ContainerDetails): boolean {
  return (State.Status === 'created' || State.Status === 'exited') && State.Running === false && !State.Paused && !State.Restarting && !State.Dead && !State.Doing && !State.Pid;
}

export async function checkReplacement(docker: DockerClient, id: string, name: string, signal?: AbortSignal) {
  const found = await docker.containers.inspect(id, { signal });
  if (found.Id !== id || found.Name !== '/' + name) throw new Error('Original container changed.');
  if (found.HostConfig.AutoRemove) throw new Error('Cannot replace an auto-remove container.');
  const restart = found.HostConfig.RestartPolicy?.Name;
  if (restart && restart !== 'no') throw new Error('Disable the original restart policy before replacing.');
  if (!inactive(found)) throw new Error('Replace requires a stopped container.');
}

async function staged(docker: DockerClient, id: string, name: string, signal?: AbortSignal) {
  const found = await docker.containers.inspect(id, { signal });
  if (found.Id !== id || found.Name !== '/' + name || found.State.Status !== 'created' || !inactive(found)) {
    throw new Error('Replacement container changed.');
  }
  return found;
}

/** Only undo known changes. A name claimed by another container stays taken. */
async function restore(docker: DockerClient, old: string, next: string, name: string, temporary: string, promoted: boolean) {
  const backup = backupName(name, old);
  await checkReplacement(docker, old, backup);
  const found = await docker.containers.inspect(next).catch((error) => {
    // A refused start can remove the new --rm container.
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  });
  if (found) {
    if (found.Id !== next || found.Name !== '/' + (promoted ? name : temporary) || !inactive(found)) {
      throw new Error('Replacement container changed.');
    }
    if (promoted) await docker.containers.rename(next, temporary);
  }
  await checkReplacement(docker, old, backup);
  await docker.containers.rename(old, name);
}

async function location(docker: DockerClient, id: string): Promise<string> {
  const short = id.slice(0, 12);
  try {
    const found = await docker.containers.inspect(id);
    return found.Id === id ? `${found.Name.replace(/^\//, '')} (${short}, ${found.State.Status})` : `${short} (unknown)`;
  } catch (error) {
    return `${short} (${messageOf(error)})`;
  }
}

/** A timeout or a failed gateway cannot say whether Docker applied the request. */
function refused(error: unknown): boolean {
  return error instanceof ApiError && error.status !== 408 && error.status < 502;
}

/** RunStore acknowledges queuing, so replacement waits for Docker's own start reply. */
export async function replaceContainer(docker: DockerClient, old: string, options: RunOptions, madeUp: string[], foreground?: TerminalStart) {
  const { name, platform, settings } = orderOf({ options, asks: [], madeUp, isCommand: true });
  const backup = backupName(name, old);
  const temporary = name + '-new-' + crypto.randomUUID().slice(0, 12);
  // A long pull may have finished after somebody else changed the source.
  await checkReplacement(docker, old, name, foreground?.signal);
  foreground?.signal?.throwIfAborted();
  let next: string | undefined;
  let step = 'creation';
  try {
    const { Id } = await docker.containers.create({ ...settings, name: temporary, platform });
    if (!Id || Id === old || (foreground && !/^[a-f0-9]{64}$/.test(Id))) throw new Error('Invalid replacement ID.');
    next = Id;
    step = 'state';
    await staged(docker, next, temporary);
    await checkReplacement(docker, old, name);
    foreground?.signal?.throwIfAborted();
    step = 'backup rename';
    await docker.containers.rename(old, backup);
    step = 'state';
    await checkReplacement(docker, old, backup);
    await staged(docker, next, temporary);
    foreground?.signal?.throwIfAborted();
    step = 'replacement rename';
    await docker.containers.rename(next, name);
    step = 'state';
    if (foreground) {
      step = 'terminal';
      await startAttached(docker, foreground, Id, !!(settings.AttachStdin && settings.OpenStdin), async (signal) => {
        await checkReplacement(docker, old, backup, signal);
        const { Config: actual, State } = await staged(docker, Id, name, signal);
        if (State.Error) throw new Error('Replacement changed before terminal startup.');
        const streams = ['Tty', 'OpenStdin', 'StdinOnce', 'AttachStdin', 'AttachStdout', 'AttachStderr'] as const;
        if (!actual || streams.some((stream) => !!actual[stream] !== !!settings[stream])) throw new Error('Terminal settings changed.');
      });
    } else {
      await checkReplacement(docker, old, backup);
      await staged(docker, next, name);
      if (!options.createOnly) {
        step = 'start';
        await docker.containers.start(next);
      }
    }
    return next;
  } catch (error) {
    // A command can still start after the event stream is lost. Do not retry or move either container.
    if (step === 'terminal' && next) {
      const reason = error instanceof TerminalStartFailure ? error.message : `Cannot confirm terminal start · ${messageOf(error)}`;
      throw new ReplacementError(`${reason} · Original ${backup} · Replacement ${name} (${next.slice(0, 12)})`);
    }
    if (!next && refused(error)) throw error;
    // A lost reply can mean a rename or start is still in flight. Never retry or reverse it.
    let reason = refused(error) || step === 'state' ? messageOf(error) : `Cannot confirm ${step}. ${messageOf(error)}`;
    if (next && refused(error) && (step === 'start' || step === 'replacement rename')) {
      try {
        await restore(docker, old, next, name, temporary, step === 'start');
      } catch (failure) {
        reason += refused(failure) ? ' · Restore failed.' : ' · Cannot confirm restore.';
        if (messageOf(failure) !== messageOf(error)) reason += ' ' + messageOf(failure);
      }
    }
    const before = await location(docker, old);
    const after = next ? await location(docker, next) : temporary;
    throw new ReplacementError(`${reason} · Original ${before} · Replacement ${after}`);
  }
}
