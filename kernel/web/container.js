// A container for the kernel's tests, on the machine of machine/. It has one program
// with a terminal, and the files that a test gives it.
//
// In Node, this uses the sources of the machine. A page gets them from server.mjs, which
// needs esbuild for that: run `npm ci` in machine/ once.

const inPage = typeof document !== 'undefined';
export const { Machine } = await import(inPage ? '../../machine/dist/machine.js' : '../../machine/src/machine.ts');

const PATH = 'PATH=/bin';
const EXITED = 256;
const SIGKILL = 9;

/** How many containers there have been. */
let count = 0;

/**
 * @typedef {object} FileDescription Without contents or a link, a directory.
 * @property {Uint8Array} [content] the contents of an ordinary file
 * @property {string} [link] the target of a symlink
 * @property {number} [mode] permissions
 * @property {number} [uid] owner
 * @property {number} [gid] group
 * @property {number} [time] when it was last changed, in milliseconds since 1970
 */

export class Container {
  #machine;
  #isShared;
  #program;
  #spec;

  /** Resolves to the status of process 1, in the layout of `wait`. */
  ended;

  /**
   * @param {object} options
   * @param {Record<string, Uint8Array | FileDescription>} [options.files] files
   *   to add, by path. Plain bytes are the contents of a program
   * @param {string[]} [options.args] the program to run and its arguments
   * @param {string[]} [options.env] the environment, as NAME=value
   * @param {{uid?: number, gid?: number, groups?: number[]}} [options.user] who
   *   the program runs as. Everything is 0 if not given
   * @param {(bytes: Uint8Array) => void} [options.onOutput] terminal output
   * @param {(text: string) => void} [options.onLog] problems with programs
   * @param {(text: string) => void} [options.onBroken] gets a stack trace when a
   *   program did something wrong, such as using an address that does not exist
   * @param {(memory: WebAssembly.Memory) => void} [options.onMemory] gets the
   *   memory of every program; only for tests
   * @param {object} [options.settings] more of what the machine calls a
   *   `ContainerSpec`, such as `hostname`, `mounts` and `networks`
   * @param {string} [options.world] what is outside of the container. See `world` in
   *   machine/src/network.ts
   * @param {Machine} [options.machine] runs this container next to others, and goes on
   *   when it stops
   */
  static async start({
    files = {},
    args,
    env = [PATH],
    user,
    onOutput = () => {},
    onLog = (text) => console.warn(text),
    onBroken,
    onMemory,
    settings = {},
    world,
    machine,
  }) {
    const container = new Container();
    container.#isShared = Boolean(machine);
    machine ??= await Machine.start({ onLog, onBroken, onMemory, network: { isOffline: true, world } });
    container.#machine = machine;
    const id = String(++count).padStart(64, 'c');
    const spec = (container.#spec = {
      id, image: '', hostname: 'kernel', domainname: '', files: [], mounts: [], networks: [], ports: [],
      limits: {}, shmSize: 64 << 20, init: false,
      program: {
        args, env, workingDir: '/', user: user ? 'tester' : '', terminal: { width: 80, height: 24 }, input: true,
      },
      ...settings,
    });
    await machine.create(spec);
    const all = user ? { ...accounts(user), ...files } : files;
    await machine.addFiles(id, Object.entries(all).map(([path, file]) => {
      if (file instanceof Uint8Array) return [path, { content: file, mode: 0o755 }];
      const { link: target, time: modified, ...rest } = file;
      return [path, { ...rest, target, modified }];
    }));
    container.#program = await machine.start(spec);
    container.ended = Promise.race([container.#passOutput(onOutput), machine.broken]);
    container.ended.catch(() => {}); // Not everybody looks at it.
    return container;
  }

  async #passOutput(onOutput) {
    for (let output; (output = await this.#program.output()); ) onOutput(output.data);
    const { code } = await this.#program.exit();
    return code > 128 ? code - 128 : code * EXITED;
  }

  /** What the user types. Ctrl-C is "\x03". */
  type(text) {
    this.#program.input(new TextEncoder().encode(text)).catch(() => {});
  }

  /** Reads a file, like `docker cp`. Also works after process 1 has ended. */
  async read(path) {
    const bytes = await this.#machine.readFile(this.#spec.id, path);
    if (!bytes) throw new Error(`${path} does not exist`);
    return bytes;
  }

  /** The size of the terminal, in characters. */
  resize(rows, columns) {
    return this.#program.resize({ width: columns, height: rows });
  }

  /** Sends a signal from outside, like `docker kill`. */
  kill(pid, signal) {
    return this.#machine.kill(this.#spec.id, pid, signal);
  }

  /** Copies the machine as it is now, and throws the copy away. Returns what that took. */
  async save() {
    const moment = await this.#machine.save();
    await this.#machine.forget(moment.id);
    return moment;
  }

  /** Numbers for tests. */
  async count() {
    return (await this.#machine.statistics()).kernel;
  }

  /** Ends everything at once. */
  async stop() {
    if (!this.#isShared) return this.#machine.stop();
    await this.#program.signal(SIGKILL);
    await this.ended;
    await this.#machine.remove(this.#spec.id);
  }
}

/** The files that say which groups a user is in. */
function accounts({ uid = 0, gid = 0, groups = [] }) {
  const encode = (lines) => ({ content: new TextEncoder().encode(lines.join('\n')) });
  return {
    '/etc/passwd': encode([`tester:x:${uid}:${gid}::/:/bin/sh`, '']),
    '/etc/group': encode([...groups.map((group) => `group${group}:x:${group}:tester`), '']),
  };
}
