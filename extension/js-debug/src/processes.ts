// js-debug asks `ps` which processes there are, and `lsof` in which folder one of them works. Few images have both, and
// some have others with these names that work in another way. The engine knows the processes itself.

import type { MachineProcess } from '@cauldron/api-client';
import type { Host, Program } from '@cauldron/node-api';

export function withProcessList(host: Host, list: () => Promise<MachineProcess[]>): Host {
  return {
    ...host,
    spawn(command, args, options) {
      if (command === 'ps') return print(list().then(toTable));
      const pid = command === 'lsof' && /^-p(\d+)$/.exec(args.at(-1) ?? '')?.[1];
      if (pid) return host.spawn('sh', ['-c', 'echo "n$(readlink "/proc/$1/cwd")"', 'sh', pid], options);
      return host.spawn(command, args, options);
    },
  };
}

/** As from `ps -o pid=PID,ppid=PPID,comm:30,command=COMMAND`. */
function toTable(processes: MachineProcess[]): string {
  const line = (pid: string | number, parent: string | number, name: string, command: string) => `${String(pid).padStart(7)} ${String(parent).padStart(7)} ${name.padEnd(30)} ${command}\n`;
  return line('PID', 'PPID', '', 'COMMAND') + processes.map(({ pid, parent, name, command }) => line(pid, parent, name.slice(0, 30), command)).join('');
}

/** A program that only says this. */
function print(text: Promise<string>): Program {
  const output = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    controller.enqueue(new TextEncoder().encode(await text));
    controller.close();
  };
  return {
    stdin: new WritableStream(),
    stdout: new ReadableStream({ start: output }),
    stderr: new ReadableStream({ start: (controller) => controller.close() }),
    ended: text.then(() => ({ code: 0, signal: null })),
    pid: Promise.resolve(0),
    kill() {},
  };
}
