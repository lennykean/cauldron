// Submit a planned launch. The terminal and the engine need different forms of the command.

import { ApiError, type CauldronClient, type DockerClient } from '@cauldron/api-client';
import type { Host } from '../host/host.ts';
import { runPull, withTag } from './pull.ts';
import { commandText, inTerminal, quote, terminalConfig, toRequest, type RunOptions } from './run-options.ts';
import { freeName, orderOf, type Around, type Plan } from './run-plan.ts';
import { backupName, checkReplacement, replaceContainer } from './run-replace.ts';

export type StartPlan = Pick<Plan, 'options' | 'asks' | 'isInTerminal'> & {
  /** Variables with values that nobody has chosen. */
  madeUp?: string[];
};

interface Launch {
  docker: DockerClient;
  cauldron: CauldronClient;
  host: Pick<Host, 'do'>;
  lookAround(): Promise<Around>;
}

interface RunForm {
  docker: DockerClient;
  host: Pick<Host, 'do' | 'canStartInTerminal'>;
  signal?: AbortSignal;
  local: boolean;
  replace?: string;
  startPull(image: string, platform?: string): Promise<boolean>;
  onRun?(image: string, plan: StartPlan): Promise<void>;
}

// Unlike run, start -a always attaches both output streams.
function checkStartStreams(options: RunOptions) {
  if (options.attach && !(options.attach.stdout && options.attach.stderr)) throw new Error('Selective --attach requires a direct terminal command.');
}

export async function submitRun({ docker, host, local, replace, startPull, onRun, signal }: RunForm, options: RunOptions, madeUp: string[]) {
  const isInTerminal = inTerminal(options);
  if (!replace && onRun) return onRun(options.image, { options, asks: [], madeUp, isInTerminal });
  if (isInTerminal) checkStartStreams(options);
  const foreground = replace && isInTerminal ? { host, signal } : undefined;
  if (foreground) {
    signal?.throwIfAborted();
    if (!host.canStartInTerminal || !onRun) throw new Error('Replace requires detached mode or Create.');
  }
  if (replace) await checkReplacement(docker, replace, options.name, foreground?.signal);
  // The form's local image list may be stale. Check again before replacing.
  const pull = await needsPull(docker, options, { local: !replace && local, signal: foreground?.signal });
  foreground?.signal?.throwIfAborted();
  const platform = options.platform.trim() || undefined;
  if (pull && !(await startPull(options.image, platform))) return;
  if (replace) {
    if (pull || options.pull === 'never') await docker.images.inspect(options.image.trim(), { platform, signal: foreground?.signal });
    const container = await replaceContainer(docker, replace, options, madeUp, foreground);
    host.do({ action: 'notify', kind: 'info', text: `Original container ${backupName(options.name, replace)}` });
    // A foreground --rm command can already have finished.
    if (!foreground) host.do({ action: 'open', view: 'container', params: { container } });
    host.do({ action: 'close' });
    return;
  }
  const { Id } = await createForRun(docker, options);
  if (!options.createOnly) await startCreated(docker, host, Id);
  host.do({ action: 'open', view: 'container', params: { container: Id } });
  if (isInTerminal) host.do({ action: 'terminal', container: Id, attach: true });
  host.do({ action: 'close' });
}

export async function launch({ docker, cauldron, host, lookAround }: Launch, found: StartPlan, typed?: string, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted();
  const { options, isInTerminal: terminal } = found;
  // A command containing variables or Home bindings must never enter terminal history.
  const text = terminal && !options.environment.length && !options.volumes.some((row) => row.home) && commandText(options, Infinity);
  if (text) {
    const command = typed ? typed.replace(/^\s*(\$\s+)?(sudo\s+)?/, '') : text;
    host.do({ action: 'type', command, runs: true });
    return undefined;
  }
  if (terminal) checkStartStreams(options);
  const name = terminal || options.name ? options.name : freeName(options.image, await lookAround());
  signal?.throwIfAborted();
  // RunStore always starts the container and always pulls missing images.
  if (!terminal && !options.createOnly && (!options.pull || options.pull === 'missing')) {
    await cauldron.runs.start(orderOf({ ...found, options: { ...options, name }, isCommand: !!typed || options.commandOrigin }), { signal });
    return name;
  }
  if (await needsPull(docker, options, { signal })) {
    signal?.throwIfAborted();
    await runPull(docker, withTag(options.image.trim()), { platform: options.platform.trim() || undefined, signal: signal ?? new AbortController().signal }, () => {});
  }
  signal?.throwIfAborted();
  // Let create return its ID even on Cancel. Without it we cannot safely undo the creation.
  const { Id } = await createForRun(docker, { ...options, name }).catch((error) => {
    if (signal?.aborted && !(error instanceof ApiError)) host.do({ action: 'notify', kind: 'error', text: 'Cannot confirm container creation.' });
    throw error;
  });
  if (signal?.aborted) {
    await removeUnstarted(docker, host, Id);
    signal.throwIfAborted();
  }
  if (options.createOnly) return name;
  if (terminal) {
    // Attach before start, including for short-lived --rm commands.
    const { AttachStdin, OpenStdin } = terminalConfig(options);
    const input = AttachStdin && OpenStdin;
    host.do({ action: 'type', command: `cauldron start ${input ? '-ai' : '-a'} ${quote(Id)}`, runs: true });
    return undefined;
  }
  await startCreated(docker, host, Id);
  if (signal?.aborted) host.do({ action: 'notify', kind: 'info', text: `Container ${Id.slice(0, 12)} started.` });
  return name;
}

async function startCreated(docker: DockerClient, host: Launch['host'], id: string) {
  try {
    await docker.containers.start(id);
  } catch (error) {
    await removeUnstarted(docker, host, id);
    throw error;
  }
}

/** A second view may already have started this container. Never force removal. */
async function removeUnstarted(docker: DockerClient, host: Launch['host'], id: string) {
  const short = id.slice(0, 12);
  try {
    const { Id, State } = await docker.containers.inspect(id);
    if (Id !== id || State.Status !== 'created' || State.Running || State.Doing) {
      host.do({ action: 'notify', kind: 'error', text: `Container ${short} was not removed.` });
      return;
    }
    await docker.containers.remove(id);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return;
    host.do({ action: 'notify', kind: 'error', text: `Cannot confirm removal of container ${short}.` });
  }
}

async function needsPull(docker: DockerClient, { image, pull, platform }: RunOptions, { local, signal }: { local?: boolean; signal?: AbortSignal }): Promise<boolean> {
  if (pull === 'always') return true;
  if ((local && !platform.trim()) || pull === 'never') return false;
  try {
    await docker.images.inspect(image.trim(), { platform: platform.trim() || undefined, signal });
    return false;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return true;
    throw error;
  }
}

function createForRun(docker: DockerClient, options: RunOptions) {
  const image = options.image.trim();
  const Image = /^(sha256:)?[0-9a-f]{12,64}$/.test(image) ? image : withTag(image);
  return docker.containers.create({ ...toRequest(options), Image });
}
