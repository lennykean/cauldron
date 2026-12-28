// Gives the records of the hardware tests to the trial module, which repeats them. See replay.mjs. Works in
// Node and in Chrome.
import { fetchModules, Trial } from './trial.mjs';

const SIZE = 1 << 20;

export class Replay {
  /** `modules` has a compiled module for each name in `files` of trial.mjs. */
  constructor(modules) {
    this.trial = new Trial(modules);
    this.trial.jit.install = (address, length) => {
      this.trial.install(this.trial.bytes(address, length).slice());
      return 0;
    };
    this.address = this.trial.exports.replay_input(SIZE);
    this.filled = 0;
  }

  /** The place for the next bytes. */
  get room() {
    return this.trial.bytes(this.address + this.filled, SIZE - this.filled);
  }

  /** So many bytes have arrived there. */
  arrived(count) {
    this.filled += count;
    // A pipe only has a few records at a time.
    if (this.filled >= SIZE / 2) this.repeat();
  }

  /** Runs all records that are complete. */
  repeat() {
    const used = this.#call('replay_records', this.filled);
    this.trial.bytes(this.address, this.filled).copyWithin(0, used);
    this.filled -= used;
  }

  /** Returns what became of each class, and a text about the mistakes. */
  end() {
    this.repeat();
    if (this.filled > 0) throw new Error('The last record is not complete');
    const text = this.#text(this.#call('replay_end'));
    const line = text.indexOf('\n');
    return { classes: JSON.parse(text.slice(0, line)), report: text.slice(line + 1) };
  }

  #call(name, ...values) {
    try {
      return this.trial.exports[name](...values);
    } catch (error) {
      throw new Error(`${error}\nThis was running:\n${this.#text(this.trial.exports.replay_trapped())}`, { cause: error });
    }
  }

  #text(result) {
    const [address, length] = new Uint32Array(this.trial.memory.buffer, result, 2);
    return new TextDecoder().decode(this.trial.bytes(address, length).slice());
  }
}

/** In a worker of Chrome: repeats the records that are at an address. */
export async function replayFrom(url) {
  const replay = new Replay(await fetchModules());
  const { body } = await fetch(url);
  for await (let bytes of body) {
    while (bytes.length > 0) {
      const now = bytes.subarray(0, replay.room.length);
      replay.room.set(now);
      replay.arrived(now.length);
      bytes = bytes.subarray(now.length);
    }
  }
  return replay.end();
}
