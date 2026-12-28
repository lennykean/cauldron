// The two places where the tests run the programs: on this PC, and in a container of our kernel.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Machine } from '../../../machine/src/machine.ts';
import type { ProcessHandle } from '../../../machine/src/types.ts';
import { imageFiles } from '../../terminal/build.ts';
import { buildPrograms, FOLDER } from '../build.ts';
import type { Streams } from '../editor-link.ts';

const root = resolve(import.meta.dirname, '../../..');
const programs = `${root}/cli/tools/programs`;

export interface Started extends Streams {
  errors: ReadableStream<Uint8Array>;
  ended: Promise<{ exit: number | null; signal: string | null }>;
  kill(signal: 'SIGINT' | 'SIGTERM'): void;
}

export interface Place {
  /** For files of a test. */
  folder: string;
  /** Starts one of our programs by its name, or in our kernel any program by its path. */
  tool(name: string, args: string[], environment?: Record<string, string>): Promise<Started>;
  close(): Promise<void>;
}

// --- This PC -------------------------------------------------------------------------------

export async function thisPc(): Promise<Place> {
  execFileSync('cargo', ['build', '-j3', '--quiet', '--manifest-path', `${programs}/Cargo.toml`], { stdio: ['ignore', 2, 2] });
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-tools-'));
  const running = new Set<ChildProcess>();
  return {
    folder,
    tool: async (name, args, environment = {}) => {
      // Without the variables of our own tools.
      const ours = Object.entries(process.env).filter(([name]) => !name.startsWith('CAULDRON_'));
      const env = { ...Object.fromEntries(ours), ...environment };
      const child = spawn(`${programs}/target/debug/cauldron-tools`, [name, ...args], { cwd: folder, env });
      running.add(child);
      const { promise: ended, resolve } = Promise.withResolvers<{ exit: number | null; signal: string | null }>();
      child.on('exit', (exit, signal) => (running.delete(child), resolve({ exit, signal })));
      return {
        readable: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        writable: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        errors: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
        ended,
        kill: (signal) => void child.kill(signal),
      };
    },
    close: async () => {
      for (const child of running) child.kill('SIGKILL');
      rmSync(folder, { recursive: true });
    },
  };
}

// --- Our kernel ----------------------------------------------------------------------------

const SIGNALS = { SIGINT: 2, SIGTERM: 15 };
const ID = 'c'.repeat(64);
const LIBEXEC = `/${FOLDER}/libexec`;

/** `parts` are the ones that a test needs besides our own programs. */
export async function ourKernel(parts: string[][] = []): Promise<Place> {
  if (!existsSync(`${root}/kernel/build/babayaga.wasm`)) {
    execFileSync(`${root}/kernel/build-kernel.sh`, { stdio: ['ignore', 2, 2] });
  }
  const env = ['PATH=/bin:/usr/bin', 'HOME=/root'];
  const program = (args: string[], more: string[] = []) => ({
    args, env: [...env, ...more], workingDir: '/work', user: '', terminal: null, input: true,
  });
  const container = {
    id: ID, image: '', hostname: 'environment', domainname: '', mounts: [], ports: [], limits: {}, shmSize: 64 << 20, init: false,
    files: [{ path: '/etc/hosts', text: '127.0.0.1\tlocalhost\n' }], networks: [], program: program([`${LIBEXEC}/init`]),
  };
  const machine = await Machine.start({ onLog: (text: string) => console.error(text), onBroken: (stack: string) => console.error(stack) });
  await machine.create(container);
  const files = imageFiles({ cauldron: Buffer.from('#!/bin/sh\n'), tools: buildPrograms() }, parts);
  await machine.addFiles(ID, [
    ...[...files.values()].map(({ path, content, link, mode }) => [`/${path}`, link === undefined ? { content, mode } : { target: link }] as const),
    ['/work', {}],
  ] as Parameters<typeof machine.addFiles>[1]);
  await machine.start(container);
  return {
    folder: '/work',
    tool: async (name, args, environment = {}) => {
      const more = Object.entries(environment).map((pair) => pair.join('='));
      const own = name === 'code' ? `/${FOLDER}/bin/code` : `${LIBEXEC}/${name}`;
      const path = name.startsWith('/') ? name : own;
      return started(await machine.exec(ID, program([path, ...args], more)));
    },
    close: () => machine.stop(),
  };
}

function started(handle: ProcessHandle): Started {
  const output = new TransformStream<Uint8Array, Uint8Array>(undefined, undefined, { highWaterMark: 16 });
  const errors = new TransformStream<Uint8Array, Uint8Array>(undefined, undefined, { highWaterMark: 1000 });
  const pass = async () => {
    const writers = { stdout: output.writable.getWriter(), stderr: errors.writable.getWriter() };
    for (let piece; (piece = await handle.output()); ) await writers[piece.stream].write(piece.data).catch(() => {});
    await Promise.all(Object.values(writers).map((writer) => writer.close().catch(() => {})));
  };
  void pass();
  const ended = handle.exit().then(({ code }) =>
    code > 128 ? { exit: null, signal: Object.entries(SIGNALS).find(([, number]) => number === code - 128)?.[0] ?? `${code}` } : { exit: code, signal: null });
  return {
    readable: output.readable,
    writable: new WritableStream({ write: (data) => handle.input(data), close: () => handle.endInput(), abort: () => handle.endInput() }),
    errors: errors.readable,
    ended,
    kill: (signal) => void handle.signal(SIGNALS[signal]),
  };
}
