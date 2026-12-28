/** Tests that do something else than on Linux, and why. At the moment, there are none. */
export const DIFFERENCES: Record<string, string> = {};

/** Tests that only work if one process is faster than another one. Nobody promises that, and on a busy PC it goes wrong. */
export const RACES = new Set([
  // A signal has to come after a subshell has started.
  'ash-misc/exitcode_trap2', 'ash-misc/exitcode_trap6', 'hush-misc/exitcode_trap2', 'hush-misc/exitcode_trap6',
  // Something has to happen in less than 0.1 seconds.
  'ash-signals/signal1', 'hush-signals/signal1',
  // Nobody waits for the process in `>(tee err)` before the file is read.
  'ash-psubst/bash_procsub',
  // $? depends on where in a loop the signal comes.
  'hush-signals/signal_read1',
]);
