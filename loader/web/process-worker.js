// Runs one program as a process. Together with kernel.js it stands in for
// Baba Yaga and does only what the demos need.
import * as L from './layout.js';
import { StackSaver } from './stack-saver.js';
import { Exit, makeWasi } from './wasi.js';

const ECHILD = 10, ENOSYS = 38;

self.onmessage = ({ data }) => {
  if (data.type !== 'start') return;
  const process = new Process(data);
  process.run();
  // The worker ends with its process.
  self.close();
};
postMessage({ type: 'ready' });

const now = () => performance.timeOrigin + performance.now();

class Process {
  constructor({ module, pid, kernelMemory, flagsMemory, snapshot, forkResult, startedAt, args }) {
    const meta = L.readMeta(module);
    this.pid = pid;
    this.words = L.blockWords(kernelMemory, pid);
    this.kernelWords = new Int32Array(kernelMemory.buffer, 0, L.BLOCK / 4);
    this.memory = new WebAssembly.Memory({
      initial: snapshot?.pages ?? meta.memory.min,
      maximum: meta.memory.max ?? 65536,
      shared: meta.memory.shared,
    });
    const flagOffset = L.flagOffset(pid);
    const [place, address] = meta.flag.split(':');
    this.flag = place === 'program'
      ? new Uint8Array(this.memory.buffer, Number(address), 1)
      : new Uint8Array(flagsMemory.buffer, flagOffset, 1);

    this.handlers = snapshot?.handlers ?? {};
    this.blocked = snapshot?.blocked ?? 0;
    // What the kernel was doing below the program's frames. See checkin().
    this.kernelFrames = snapshot?.kernelFrames ?? [];
    this.forkResult = forkResult;
    this.startedAt = startedAt;
    this.saver = new StackSaver();

    const imports = {
      env: { memory: this.memory },
      cauldron: {
        checkin: () => this.checkin(),
        grow: (delta) => this.memory.grow(delta),
        flags: flagsMemory,
        flag: flagOffset,
        ...this.saver.imports,
      },
      wasi_snapshot_preview1: makeWasi(this, (fd, bytes) =>
        postMessage({ type: 'output', text: new TextDecoder().decode(bytes) }), args),
      wosix_1: {
        fork: () => this.fork(),
        wait: (status) => this.wait(status),
        getpid: () => this.pid,
        sigaction: (signal, handler) => {
          this.handlers[signal] = handler;
          return 0;
        },
      },
    };
    // This writes the program's initial data into the memory. For a restored
    // process, the saved memory then replaces it.
    this.exports = new WebAssembly.Instance(module, imports).exports;
    this.saver.attach(this.memory, this.exports, meta.globalsBytes);
    this.entry = snapshot?.entry ?? (this.exports['cauldron.start'] ? 'cauldron.start' : '_start');
    if (snapshot) {
      new Uint8Array(this.memory.buffer).set(new Uint8Array(snapshot.memory));
      this.saver.restoreGlobals({ globals: new Uint8Array(snapshot.globals) });
      this.pendingState = { stack: new Uint8Array(snapshot.stack) };
    }
    postMessage({ type: 'started', flag: this.flag });
  }

  run() {
    try {
      let state = this.pendingState;
      this.pendingState = null;
      for (;;) {
        state = state
          ? this.saver.rebuild(state)
          : this.saver.run(() => this.exports[this.entry]());
        if (state) {
          const unwoundAt = now();
          const memory = copyOf(new Uint8Array(this.memory.buffer));
          const copyMs = now() - unwoundAt;
          const unwindMs = unwoundAt - this.saving.startedAt;
          const parentStack = this.saving.reason === 'fork' ? state.stack.slice() : null;
          const snapshot = {
            memory,
            stack: state.stack.buffer,
            globals: state.globals.buffer,
            pages: memory.byteLength / L.PAGE,
            handlers: { ...this.handlers },
            blocked: this.blocked,
            kernelFrames: structuredClone(this.kernelFrames),
            entry: this.entry,
            times: { unwind: unwindMs, copy: copyMs },
          };
          if (this.saving.reason === 'save') {
            postMessage({ type: 'saved', snapshot }, [snapshot.memory, snapshot.stack, snapshot.globals]);
            return;
          }
          const pid = Atomics.add(this.kernelWords, L.NEXT_PID, 1);
          const { startedAt } = this.saving;
          postMessage({ type: 'fork', pid, snapshot, startedAt },
            [snapshot.memory, snapshot.stack, snapshot.globals]);
          this.forkResult = pid;
          this.startedAt = startedAt;
          state = { stack: parentStack };
        } else if (this.entry === 'cauldron.start') {
          this.entry = '_start';
        } else {
          throw new Exit(0);
        }
      }
    } catch (error) {
      const code = error instanceof Exit ? error.code : 139;
      if (!(error instanceof Exit)) {
        postMessage({ type: 'output', text: `crashed: ${error?.stack ?? error}\n` });
      }
      postMessage({ type: 'exit', code });
    }
  }

  // --- System calls

  fork() {
    if (this.saver.rebuilding) {
      this.saver.arrived();
      postMessage({ type: 'forked', result: this.forkResult, ms: now() - this.startedAt });
      return this.forkResult;
    }
    if (!this.exports['cauldron.continue']) return -ENOSYS;
    this.saving = { reason: 'fork', startedAt: now() };
    this.saver.begin();
    return 0; // Unreachable: begin() throws the save exception.
  }

  wait(status) {
    postMessage({ type: 'wait' });
    Atomics.wait(this.words, L.WAIT, 0);
    const pid = this.words[L.CHILD_PID];
    if (pid > 0 && status) new DataView(this.memory.buffer).setInt32(status, this.words[L.CHILD_CODE], true);
    Atomics.store(this.words, L.WAIT, 0);
    return pid > 0 ? pid : -ECHILD;
  }

  // --- The check-in. The program calls this when it finds the flag set.

  checkin() {
    let work;
    let resumingHandler = false;
    if (this.saver.rebuilding) {
      work = this.kernelFrames.pop();
      if (work.saved) {
        this.saver.arrived();
        return;
      }
      resumingHandler = true;
    } else {
      // Clear the flag before looking for work, so that no request gets lost.
      Atomics.store(this.flag, 0, 0);
      work = { signal: 0 };
    }
    for (;;) {
      if (!resumingHandler && !work.signal) {
        const pending = Atomics.load(this.words, L.SIGNALS) & ~this.blocked;
        if (!pending) break;
        const signal = 31 - Math.clz32(pending & -pending);
        Atomics.and(this.words, L.SIGNALS, ~(1 << signal));
        if (!this.handlers[signal]) throw new Exit(128 + signal);
        // A signal is blocked while its own handler runs.
        this.blocked |= 1 << signal;
        work.signal = signal;
      }
      try {
        if (resumingHandler) {
          resumingHandler = false;
          this.exports['cauldron.continue']();
        } else {
          this.exports['cauldron.run_handler'](this.handlers[work.signal], work.signal);
        }
      } catch (error) {
        if (this.saver.isSave(error)) {
          this.kernelFrames.push(work);
        }
        throw error;
      }
      this.blocked &= ~(1 << work.signal);
      work.signal = 0;
    }
    if (Atomics.load(this.words, L.STOP)) {
      postMessage({ type: 'stopped' });
      while (Atomics.load(this.words, L.STOP)) Atomics.wait(this.words, L.STOP, 1);
      postMessage({ type: 'continued' });
    }
    if (Atomics.exchange(this.words, L.SAVE, 0)) {
      this.kernelFrames.push({ saved: true });
      this.saving = { reason: 'save', startedAt: now() };
      this.saver.begin();
    }
  }
}

/** A copy that is not shared, so that it can be transferred to another worker. */
function copyOf(bytes, at = 0, length = bytes.length) {
  const copy = new Uint8Array(length);
  copy.set(bytes.subarray(at, at + length));
  return copy.buffer;
}
