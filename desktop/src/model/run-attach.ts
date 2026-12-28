import type { DockerClient } from '@cauldron/api-client';
import type { Host } from '../host/host.ts';

export interface TerminalStart {
  host: Pick<Host, 'do' | 'canStartInTerminal'>;
  signal?: AbortSignal;
}

/** Includes opening Cauldron's own terminal for the first time. */
const START_TIMEOUT = 60_000;

export class TerminalStartFailure extends Error {}

/** A failed start leaves the new container in Created. Inspection cannot confirm a start. */
async function startFailure(docker: DockerClient, id: string, signal: AbortSignal, finishing = false): Promise<TerminalStartFailure | undefined> {
  // A quick --rm may already be gone. Keep observing events if the state is unavailable.
  const found = await docker.containers.inspect(id, { signal }).catch(() => undefined);
  if (signal.aborted || found?.Id !== id || found.State.Status !== 'created' || found.State.Running) return;
  const reason = found.State.Error?.trim().split(/[\r\n]/, 1)[0]?.replace(/^exec: "([^"]+)": stat \1: /, '$1: ');
  if (!found.State.Doing && reason) return new TerminalStartFailure(reason.length > 160 ? reason.slice(0, 159) + '…' : reason);
  // The engine clears Doing just before recording State.Error. Allow one fresh read at that edge.
  if (finishing) return startFailure(docker, id, signal);
}

/** The completion event may have been lost. Bound the last read even if the connection hangs. */
async function finalFailure(docker: DockerClient, id: string, stopped?: AbortSignal) {
  const last = new AbortController();
  const signal = stopped ? AbortSignal.any([stopped, last.signal]) : last.signal;
  const deadline = setTimeout(() => last.abort(), 1_000);
  const done = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  try {
    return await Promise.race([startFailure(docker, id, signal), done]);
  } finally {
    clearTimeout(deadline);
    last.abort();
  }
}

/** The CLI attaches before starting. The engine can confirm that order, even for a short-lived --rm command. */
export async function startAttached(docker: DockerClient, { host, signal: stopped }: TerminalStart, id: string, input: boolean, check: (signal: AbortSignal) => Promise<void>) {
  stopped?.throwIfAborted();
  const controller = new AbortController();
  const signal = stopped ? AbortSignal.any([stopped, controller.signal]) : controller.signal;
  let attached = false;
  const timeout = new Error('Timed out.');
  const timer = setTimeout(() => controller.abort(timeout), START_TIMEOUT);
  const end = Promise.withResolvers<never>();
  const abort = () => end.reject(signal.reason);
  signal.addEventListener('abort', abort);
  const watch = async () => {
    // A container filter would exclude Cauldron's own events. Check every actor by full ID below.
    const filters = { type: ['container', 'cauldron'], event: ['attach', 'start', 'detach', 'destroy', 'doing'] };
    const events = await docker.events({ filters, signal });
    const reader = events.getReader();
    let sent = false;
    const confirm = async () => {
      let changes = 0;
      for (;;) {
        const { value: event, done } = await Promise.race([reader.read(), end.promise]);
        if (done) throw new Error('Event stream closed.');
        if (event.Actor.ID !== id) continue;
        if (event.Type === 'cauldron' && event.Action === 'doing') {
          if (!attached) throw new Error('Replacement changed before terminal startup.');
          // The engine reports the beginning and end, even on failure. Keep reading start events meanwhile.
          if (++changes <= 2) {
            void startFailure(docker, id, signal, changes === 2).then((failure) => {
              if (failure) controller.abort(failure);
            });
          }
          continue;
        }
        if (event.Type !== 'container') continue;
        if (!sent) throw new Error('Replacement changed before terminal startup.');
        if (event.Action === 'attach') attached = true;
        if (event.Action === 'detach') throw new Error('Terminal detached before start.');
        if (event.Action === 'destroy') throw new Error('Replacement removed.');
        if (event.Action === 'start') {
          if (!attached) throw new Error('Start preceded attachment.');
          return;
        }
      }
    };
    try {
      // Observe events during the final state checks. An earlier attachment belongs to another client.
      signal.throwIfAborted();
      const started = confirm();
      await Promise.race([check(signal), started, end.promise]);
      signal.throwIfAborted();
      if (!host.canStartInTerminal) throw new Error('Terminal unavailable.');
      sent = true;
      host.do({ action: 'type', command: `cauldron start ${input ? '-ai' : '-a'} ${id}`, runs: true });
      await started;
    } finally {
      reader.releaseLock();
      await events.cancel();
    }
  };
  try {
    // Bound subscription and cleanup as well as individual reads.
    await Promise.race([watch(), end.promise]);
  } catch (error) {
    if (error === timeout && attached && !stopped?.aborted) {
      const failure = await finalFailure(docker, id, stopped);
      if (failure) throw failure;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    controller.abort();
  }
}
