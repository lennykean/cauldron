// The ticker sets the flag every 0.1 to 0.5 ms and notes the time. The runner
// runs the program, and its check-in notes how much time has passed.
import * as L from './layout.js';
import { Exit, makeWasi } from './wasi.js';

const FLAG = 0, ANSWERED = 1, PING = 2, PONG = 3; // 32-bit words
const SET_AT = 4, TICKER_TIME = 5; // 64-bit words, so from byte 32
const now = () => performance.now();

const roles = {
  ticker({ memory }) {
    const words = new Int32Array(memory.buffer);
    const times = new Float64Array(memory.buffer);
    // Let the runner compare its clock with ours.
    for (let i = 1; i <= 1000; i++) {
      while (Atomics.load(words, PING) !== i);
      times[TICKER_TIME] = now();
      Atomics.store(words, PONG, i);
    }
    // Timers on Windows are too coarse for this, so it waits in a loop.
    for (;;) {
      const next = now() + 0.1 + Math.random() * 0.4;
      while (now() < next);
      Atomics.store(words, ANSWERED, 0);
      times[SET_AT] = now();
      Atomics.store(words, FLAG, 1);
      while (!Atomics.load(words, ANSWERED));
    }
  },

  runner({ module, memory, ms }) {
    const words = new Int32Array(memory.buffer);
    const times = new Float64Array(memory.buffer);
    let offset = 0, best = Infinity;
    for (let i = 1; i <= 1000; i++) {
      const sent = now();
      Atomics.store(words, PING, i);
      while (Atomics.load(words, PONG) !== i);
      const received = now();
      if (received - sent < best) {
        best = received - sent;
        offset = (sent + received) / 2 - times[TICKER_TIME];
      }
    }
    const setAt = () => times[SET_AT] + offset;

    const meta = L.readMeta(module);
    const delays = [];
    let runStart;
    // Also called at the end of a run, for a flag that the program never saw.
    const checkin = () => {
      const at = now();
      const set = setAt();
      Atomics.store(words, FLAG, 0);
      if (set >= runStart) delays.push(at - set);
      Atomics.store(words, ANSWERED, 1);
    };
    const end = now() + ms;
    for (let run = 0; now() < end; run++) {
      if (run === 5) delays.length = 0; // The first runs are still being compiled
      const program = { memory: new WebAssembly.Memory({ initial: meta.memory.min, maximum: meta.memory.max ?? 65536, shared: meta.memory.shared }) };
      const instance = new WebAssembly.Instance(module, {
        env: { memory: program.memory },
        wasi_snapshot_preview1: makeWasi(program, () => {}),
        wosix_1: { fork: () => -1, wait: () => -1 },
        cauldron: { checkin, flags: memory, flag: 0 },
      });
      runStart = now();
      try {
        instance.exports._start();
      } catch (error) {
        if (!(error instanceof Exit)) throw error;
      }
      if (Atomics.load(words, FLAG)) checkin();
    }
    postMessage({ delays });
  },
};
onmessage = ({ data }) => roles[self.name](data);
