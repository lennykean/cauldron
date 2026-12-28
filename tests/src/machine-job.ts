// Runs one command on a machine. The same code works in Node and in a page.
import type { ContainerSpec, Machine, NetworkConnection, Output, ProcessHandle, Program } from '../../machine/src/machine.ts';
import { Rewinder } from './rewinder.ts';
import { typist, type Typing } from './typist.ts';

export interface Job {
  args: string[];
  env: string[];
  workingDir: string;
  user: string;
  terminal: boolean;
  input: string;
  /** Instead of `input`: what somebody types into the terminal. */
  typing?: Typing[];
  /** Is the container in a network that leads to the internet? */
  internet: boolean;
  limitSeconds: number;
  /** Goes back to earlier moments while the program runs, with random numbers from this seed. */
  rewind?: number;
}

/** What Docker gives to the first container that is in no network of its own. */
const BRIDGE: NetworkConnection = {
  network: 'bridge',
  address: '172.17.0.2',
  prefixLength: 16,
  gateway: '172.17.0.1',
  mac: '02:42:ac:11:00:02',
  names: ['test'],
};

export interface Answer {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
  /** CPU time of the whole machine. Only known in Node. */
  cpuMs?: number;
  timedOut: boolean;
  /** Also set if it was stopped earlier, because nothing happened any more. */
  hangs?: boolean;
  broken?: string;
  /** When the machine was saved, and when it went back, if it did. */
  moments?: string;
}

/** Output beyond this is dropped. */
const MAX_OUTPUT = 16 << 20;

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** The same settings as those of the containers in `docker.ts`. */
export function specFor(job: Job): ContainerSpec {
  const program: Program = {
    args: job.args,
    env: job.env,
    workingDir: job.workingDir,
    user: job.user,
    terminal: job.terminal ? { width: 80, height: 24 } : null,
    input: true,
  };
  return {
    id: hex(crypto.getRandomValues(new Uint8Array(32))),
    image: '',
    program,
    hostname: 'test',
    domainname: '',
    files: [
      { path: '/etc/resolv.conf', text: 'nameserver 127.0.0.11\noptions ndots:0\n' },
      { path: '/etc/hostname', text: 'test\n' },
      { path: '/etc/hosts', text: '127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n' + `${job.internet ? BRIDGE.address : '127.0.0.1'}\ttest\n` },
    ],
    mounts: [],
    networks: job.internet ? [BRIDGE] : [],
    ports: [],
    limits: {},
    shmSize: 64 << 20,
    init: false,
  };
}

/** What a program has written. When the machine goes back, this does too. */
export class Collector {
  #parts: Output[] = [];

  add(output: Output): void {
    // If the machine went back, some of this was there before.
    while (this.#parts.length && this.#parts.at(-1)!.at >= output.at) this.#parts.pop();
    // A copy, because browsers do not decode text in shared memory.
    if (output.at < MAX_OUTPUT) this.#parts.push({ ...output, data: output.data.slice() });
  }

  /** For a moment of the machine. There can be a little more than what the program had written then. */
  save(): Output[] {
    return [...this.#parts];
  }

  restore(parts: Output[]): void {
    this.#parts = [...parts];
  }

  text(stream: Output['stream']): string {
    const decoder = new TextDecoder();
    const parts = this.#parts.filter((part) => part.stream === stream);
    return parts.map(({ data }) => decoder.decode(data, { stream: true })).join('') + decoder.decode();
  }
}

/**
 * Starts the container, whose files are there, and waits for its end. After a time limit
 * or a failure of the machine, the machine has to be thrown away. `idle` ends when nothing
 * happens any more, if somebody can find that out.
 */
export async function runJob(
  machine: Pick<Machine, 'start' | 'broken' | 'save' | 'restore' | 'forget'>,
  spec: ContainerSpec,
  job: Job,
  idle?: Promise<void>,
): Promise<Answer> {
  const start = performance.now();
  const collected = new Collector();
  const answer = (code: number | null, more: Partial<Answer> = {}): Answer => ({
    code,
    stdout: collected.text('stdout'),
    stderr: collected.text('stderr'),
    ms: Math.round(performance.now() - start),
    timedOut: false,
    ...more,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Answer>((resolve) => {
    timer = setTimeout(() => resolve(answer(null, { timedOut: true })), job.limitSeconds * 1000);
  });

  const work = async (): Promise<Answer> => {
    let program: ProcessHandle;
    try {
      program = await machine.start(spec);
    } catch (error) {
      const { kind, message } = error as Error & { kind?: string };
      // As `docker run` reports it.
      const code = kind === 'programNotFound' ? 127 : kind === 'cannotRun' ? 126 : null;
      if (code === null) throw error;
      return answer(code, { stderr: `${message}\n` });
    }
    const type = (text: string): Promise<void> => program.input(new TextEncoder().encode(text));
    const next = job.typing && typist(job.typing);
    if (next) for (const text of next('')) await type(text);
    // A program can end without having read its input, which is no problem.
    else void (job.input ? type(job.input) : Promise.resolve()).then(() => program.endInput()).catch(() => {});
    const seen = new TextDecoder();
    // What somebody has typed would not fit to an earlier moment.
    const rewinder = job.rewind === undefined || job.typing ? null : new Rewinder(machine, collected, job.rewind);
    for (;;) {
      for (let output; (output = await program.output()); ) {
        collected.add(output);
        if (next) for (const text of next(seen.decode(output.data.slice(), { stream: true }))) await type(text);
      }
      const { code } = await program.exit();
      // If the machine went back at the last moment, the program runs again.
      if (!(await rewinder?.wentBack())) return answer(code, rewinder ? { moments: rewinder.story } : {});
    }
  };
  try {
    const hangs = idle?.then(() => answer(null, { timedOut: true, hangs: true }));
    return await Promise.race([work(), late, machine.broken, ...(hangs ? [hangs] : [])]);
  } catch (error) {
    return answer(null, { broken: String((error as Error).message ?? error) });
  } finally {
    clearTimeout(timer);
  }
}
