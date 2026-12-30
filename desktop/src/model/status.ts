// The state of a container in one word.

import type { ContainerDetails, ContainerSummary, Doing } from '@cauldron/api-client';
import { duration, when } from './format.ts';

/** `checked` runs, and its first health check is not over. */
export type DockerStatus = 'running' | 'checked' | 'healthy' | 'unhealthy' | 'paused' | 'again' | 'created' | 'exited' | 'failed' | 'removing' | Doing;
/** While its project is made, a container can be `waiting` for another one, or it `asks` for something from somebody. */
export type Status = DockerStatus | 'waiting' | 'asks';

/** Whatever somebody has stopped, or the end of the page, is no failure. A real Docker does not say so, and then the exit code has to do. */
export function statusOf({ State, Status, EndedBy, Doing }: Pick<ContainerSummary, 'State' | 'Status' | 'EndedBy' | 'Doing'>): DockerStatus {
  if (Doing && State !== 'restarting') return Doing;
  if (State === 'running') {
    if (Status.endsWith('(unhealthy)')) return 'unhealthy';
    if (Status.endsWith('(healthy)')) return 'healthy';
    return Status.endsWith('(health: starting)') ? 'checked' : 'running';
  }
  if (State === 'restarting') return 'again';
  if (State === 'paused' || State === 'created' || State === 'removing') return State;
  if (EndedBy) return 'exited';
  const code = /^Exited \((\d+)\)/.exec(Status)?.[1];
  return code === undefined || STOPPED.has(code) ? 'exited' : 'failed';
}

/** 143 is SIGTERM and 137 SIGKILL, both from `docker stop`, and 130 is Ctrl-C. */
const STOPPED = new Set(['0', '130', '137', '143']);

export const isRunning = (status: Status): boolean => status === 'running' || status === 'checked' || status === 'healthy' || status === 'unhealthy';

/** Somebody has asked for something, and it is not done yet. */
export const isUnderWay = (status: Status): status is Doing => status === 'starting' || status === 'stopping' || status === 'restarting';

export const statusWords: Record<Status, string> = {
  running: 'Running',
  checked: 'Running, health check is starting',
  healthy: 'Running and healthy',
  unhealthy: 'Running, but not healthy',
  paused: 'Paused',
  again: 'Starts again and again',
  starting: 'Starting',
  stopping: 'Stopping',
  restarting: 'Restarting',
  created: 'Created',
  exited: 'Exited',
  failed: 'Exited with an error',
  removing: 'Removing',
  waiting: 'Waits for others',
  asks: 'Needs an answer',
};

const SIGNALS: Record<number, string> = { 1: 'SIGHUP', 2: 'SIGINT', 3: 'SIGQUIT', 4: 'SIGILL', 6: 'SIGABRT', 7: 'SIGBUS', 8: 'SIGFPE', 9: 'SIGKILL', 11: 'SIGSEGV', 13: 'SIGPIPE', 15: 'SIGTERM' };

/** It ran until Cauldron closed, and nobody has started it again. The column has no room for more. */
const OFF_SINCE = 'off since closing';

/** Whether the container itself ended from out of memory (not a past child OOM or a user stop). */
export function isOomEnded({ ExitCode, OOMKilled, EndedBy }: Pick<ContainerDetails['State'], 'ExitCode' | 'OOMKilled' | 'EndedBy'>): boolean {
  return Boolean(OOMKilled && !EndedBy && ExitCode === 137);
}

/** Why a container does not run any more. */
export function exitWords({ ExitCode, OOMKilled, Error, EndedBy }: Pick<ContainerDetails['State'], 'ExitCode' | 'OOMKilled' | 'Error' | 'EndedBy'>): string {
  if (Error) return Error;
  if (EndedBy === 'engine') return 'Off since Cauldron closed';
  if (isOomEnded({ ExitCode, OOMKilled, EndedBy })) return `Ran out of memory (exit code ${ExitCode})`;
  if (ExitCode === 0) return 'Exited';
  const signal = SIGNALS[ExitCode - 128];
  return signal ? `Ended by ${signal} (exit code ${ExitCode})` : `Exited with code ${ExitCode}`;
}

// Docker reports the zero date until the start time is available.
export function runningFor(words: string, state: ContainerDetails['State'] | undefined, now: number): string {
  const started = state ? Date.parse(state.StartedAt) : 0;
  return started > 0 ? `${words} for ${duration(now - started)}` : words;
}

/** For lists, after the name of the container: `running for 2 h`, `ended with code 1, 3 min ago`. */
export function stateWords(status: Status, state: ContainerDetails['State'] | undefined, now: number): string {
  if (isRunning(status)) {
    if (status === 'checked') return 'checking health';
    const words = status === 'unhealthy' ? 'unhealthy' : status === 'healthy' ? 'healthy' : 'running';
    return runningFor(words, state, now);
  }
  if (status === 'paused') return 'paused';
  if (status === 'again') return 'keeps restarting';
  if (status === 'created') return 'created';
  // The same words as in the side bar.
  if (status === 'removing' || isUnderWay(status)) return status;
  if (!state) return status === 'failed' ? 'failed' : 'stopped';
  const { ExitCode, EndedBy, Error: error } = state;
  if (error) return error;
  const time = when(Date.parse(state.FinishedAt), now);
  if (isOomEnded(state)) return `out of memory, ${time}`;
  if (EndedBy === 'engine') return OFF_SINCE;
  if (EndedBy) return `stopped ${time}`;
  if (status === 'failed') return `ended ${SIGNALS[ExitCode - 128] ? `by ${SIGNALS[ExitCode - 128]}` : `with code ${ExitCode}`}, ${time}`;
  return `${ExitCode === 0 ? 'ended' : 'stopped'} ${time}`;
}
