// The worker that a program for Node runs in.
//
// It has the files of one container, and nothing else of it. The program can come from the project, and nobody has
// checked that. So this worker never gets a connection to the engine.

import { Buffer } from 'buffer';
import fs from 'fs';
import path from 'path';
import { Readable, Writable } from 'stream';
import { format } from 'util';
import { setHost, shareNames, systemError } from '@cauldron/node-api';
import * as globals from '../../node-api/src/globals.ts';
import { outputs } from '../../node-api/src/files/sync.ts';
import { SyncFiles } from '@cauldron/sync-files';
import { builtins } from './builtins.ts';
import { hostFiles, promised } from './host-files.ts';
import { Loader } from './loader.ts';
import type { FromProgram, ProgramStart, ToProgram } from './protocol.ts';

const { process } = globals;

self.onmessage = ({ data }: MessageEvent<ProgramStart>) => {
  self.onmessage = null;
  run(data);
};

function run({ script, args, execArgv, cwd, env, home, user, pid, seat, names, port }: ProgramStart): void {
  const say = (message: FromProgram, transfer: Transferable[] = []) => port.postMessage(message, transfer);
  const files = hostFiles(new SyncFiles(seat));
  if (names) shareNames(names);
  setHost({ home, user, env, files: promised(files), filesSync: files, spawn: unknown('spawn'), connect: unknown('connect'), killTree: unknown('kill'), isAlive: async () => false });

  let folder = cwd;
  const stdin = new Readable({ read() {} });
  const output = (descriptor: 1 | 2) => {
    const write = (data: Uint8Array) => {
      const copy = new Uint8Array(data);
      say({ type: 'output', descriptor, data: copy }, [copy.buffer]);
    };
    outputs.set(descriptor, write);
    return new Writable({
      decodeStrings: true,
      write(data, _encoding, done) {
        write(data);
        done();
      },
    });
  };
  const [stdout, stderr] = [output(1), output(2)];
  Object.assign(process, {
    argv: [process.execPath, script, ...args],
    execArgv: [...execArgv],
    pid,
    ppid: 1,
    connected: true,
    stdin,
    stdout,
    stderr,
    cwd: () => folder,
    chdir(to: string) {
      folder = path.resolve(to);
    },
    send(message: unknown, ...rest: unknown[]) {
      say({ type: 'message', json: JSON.stringify(message) });
      const callback = rest.find((arg) => typeof arg === 'function') as ((error: null) => void) | undefined;
      if (callback) queueMicrotask(() => callback(null));
      return true;
    },
    disconnect() {
      Object.assign(process, { connected: false });
    },
    exit(code: number = process.exitCode ?? 0): never {
      process.emit('exit', code);
      say({ type: 'exit', code });
      self.close();
      // The code after this must not run any more.
      throw new Exit();
    },
  });

  port.onmessage = ({ data }: MessageEvent<ToProgram>) => {
    if (data.type === 'message') process.emit('message', JSON.parse(data.json));
    else stdin.push(data.data && Buffer.from(data.data));
  };

  /** What Node does with an error that nobody has caught. */
  const fail = (error: unknown, event: 'uncaughtException' | 'unhandledRejection') => {
    if (error instanceof Exit) return;
    if (process.emit(event, error, event)) return;
    if (event === 'unhandledRejection' && process.emit('uncaughtException', error, event)) return;
    stderr.write(`${(error as Error)?.stack ?? error}\n`);
    try {
      process.exit(1);
    } catch {}
  };
  self.onerror = (_event, _source, _line, _column, error) => {
    fail(error, 'uncaughtException');
    return true;
  };
  self.onunhandledrejection = (event) => {
    event.preventDefault();
    fail(event.reason, 'unhandledRejection');
  };

  // Code for Node expects these without an import.
  Object.assign(globalThis, globals);
  const print = (to: Writable) => (...args: unknown[]) => void to.write(`${format(...args)}\n`);
  Object.assign(console, { log: print(stdout), info: print(stdout), debug: print(stdout), dir: print(stdout), error: print(stderr), warn: print(stderr), trace: print(stderr) });
  const loader = new Loader({
    builtins,
    files: {
      find(path) {
        try {
          const found = files.stat(path, true);
          return { path: found.path, isFile: found.type === 'file' };
        } catch {
          return undefined;
        }
      },
      read: (path) => fs.readFileSync(path, 'utf8') as string,
    },
  });
  try {
    loader.runMain(path.resolve(script));
  } catch (error) {
    fail(error, 'uncaughtException');
  }
}

/** The program has ended. */
class Exit extends Error {}

const unknown = (syscall: string) => (): never => {
  throw systemError('ENOSYS', syscall);
};
