// Just enough of WASI to run the test programs: output, arguments, time.
// The real system calls will be wosix. These programs are built for WASI because
// a C library for wosix does not exist yet.
const ENOSYS = 52, EBADF = 8;

export class Exit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/**
 * @param {{ memory: WebAssembly.Memory }} program filled in once the memory exists
 * @param {(fd: number, bytes: Uint8Array) => void} write
 */
export function makeWasi(program, write, args = ['program']) {
  const view = () => new DataView(program.memory.buffer);
  const bytes = () => new Uint8Array(program.memory.buffer);
  const encoded = args.map((arg) => new TextEncoder().encode(`${arg}\0`));
  const functions = {
    args_sizes_get(count, size) {
      view().setUint32(count, encoded.length, true);
      view().setUint32(size, encoded.reduce((sum, arg) => sum + arg.length, 0), true);
      return 0;
    },
    args_get(pointers, buffer) {
      for (const arg of encoded) {
        view().setUint32(pointers, buffer, true);
        bytes().set(arg, buffer);
        pointers += 4;
        buffer += arg.length;
      }
      return 0;
    },
    environ_sizes_get(count, size) {
      view().setUint32(count, 0, true);
      view().setUint32(size, 0, true);
      return 0;
    },
    environ_get: () => 0,
    clock_time_get(id, precision, result) {
      view().setBigUint64(result, BigInt(Math.round(performance.now() * 1e6)), true);
      return 0;
    },
    fd_write(fd, vectors, count, written) {
      let total = 0;
      for (let i = 0; i < count; i++) {
        const address = view().getUint32(vectors + i * 8, true);
        const length = view().getUint32(vectors + i * 8 + 4, true);
        write(fd, bytes().slice(address, address + length));
        total += length;
      }
      view().setUint32(written, total, true);
      return 0;
    },
    fd_fdstat_get(fd, result) {
      if (fd > 2) return EBADF;
      bytes().fill(0, result, result + 24);
      bytes()[result] = 2; // character device
      // All rights except seek and tell. The C library takes that for a terminal
      // and then prints every line at once.
      view().setBigUint64(result + 8, 0xffffffffffffffffn & ~0x24n, true);
      return 0;
    },
    fd_prestat_get: () => EBADF,
    fd_close: () => 0,
    random_get(address, length) {
      // Fixed, so that every run does the same work.
      for (let i = 0; i < length; i++) bytes()[address + i] = (i * 167 + 13) & 255;
      return 0;
    },
    proc_exit(code) {
      throw new Exit(code);
    },
  };
  return new Proxy(functions, { get: (target, name) => target[name] ?? (() => ENOSYS) });
}
