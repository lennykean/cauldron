// All Linux calls by number, for strace.ts.

import type { Calls } from './strace-print.ts';
import { files } from './strace-files.ts';
import { ioctl } from './strace-ioctl.ts';
import { memory } from './strace-memory.ts';
import { processes } from './strace-processes.ts';
import { signals } from './strace-signals.ts';
import { sockets } from './strace-sockets.ts';

export const calls: Calls = { ...files, ...ioctl, ...memory, ...processes, ...signals, ...sockets };
