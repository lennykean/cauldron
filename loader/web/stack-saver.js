// The kernel's side of saving and rebuilding a program's stack.
//
// The saved stack goes into the program's own memory, so that no program ever
// needs a memory of the kernel. The kernel lends it the last megabyte for that
// and puts the old content back before the program continues.
//
// To save:     begin() inside a call from the program. The program then comes
//              apart, and run() returns what was saved.
// To continue: rebuild() builds the stack up again, until the program makes the
//              same call once more. There, arrived() has to be called first.

/** Large enough: everything in a saved stack was also on the browser's stack, and
 * that is limited to about 1 MB. */
const AREA = 1 << 20;
const PAGE = 65536;
/** Leave the first cache line untouched: flag=program:0 lives at byte 0. */
const MIN_AT = 64;
/** Keeps what the program had there. Reused, because new memory is slow. */
const original = new Uint8Array(AREA);

/** What both ways of saving have in common */
class Saver {
  /** True while the program goes back to where it was */
  rebuilding = false;
  imports = {};

  /** @param {{ grow?: boolean }} [options] whether a small memory may grow for this */
  constructor({ grow = true } = {}) {
    this.mayGrow = grow;
  }

  attach(memory, exports, globalsBytes) {
    Object.assign(this, { memory, exports, globalsBytes });
  }

  get memoryEnd() {
    return this.memory.buffer.byteLength;
  }

  /** Lends the program its last megabyte, before the stack is saved. */
  lend() {
    if (this.memoryEnd < AREA + PAGE && this.mayGrow) {
      // A few more pages do not disturb a program, and keep byte 0 untouched.
      try { this.memory.grow((AREA + PAGE - this.memoryEnd) / PAGE); } catch { /* its maximum is lower */ }
    }
    const at = Math.max(Math.min(MIN_AT, this.memoryEnd), this.memoryEnd - AREA);
    this.#borrow(at, Math.min(AREA, this.memoryEnd - at));
  }

  /** Copies the saved stack and the globals, and puts the old content back. */
  collect(used) {
    const stack = this.#bytes(this.at, used).slice();
    this.exports['cauldron.save_globals'](this.at);
    const globals = this.#bytes(this.at, this.globalsBytes).slice();
    this.#giveBack(Math.max(used, this.globalsBytes));
    return { stack, globals };
  }

  /** For a new instance. Its memory must already have the program's content. */
  restoreGlobals({ globals }) {
    if (!globals.length) return;
    this.#borrow(Math.min(MIN_AT, this.memoryEnd), globals.length);
    this.#bytes(this.at, globals.length).set(globals);
    this.exports['cauldron.restore_globals'](this.at);
    this.#giveBack(globals.length);
  }

  /** Writes the saved stack to memory, before the program is rebuilt. */
  put({ stack }) {
    const at = Math.max(Math.min(MIN_AT, this.memoryEnd), this.memoryEnd - AREA);
    this.#borrow(at, stack.length);
    this.#bytes(this.at, stack.length).set(stack);
    this.length = stack.length;
    this.rebuilding = true;
  }

  /** The program is back in the call during which it was saved. */
  arrived() {
    this.#giveBack(this.length);
    this.rebuilding = false;
  }

  #bytes(at, length) {
    return new Uint8Array(this.memory.buffer, at, length);
  }

  #borrow(at, length) {
    this.at = at;
    original.set(this.#bytes(at, Math.min(length, this.memoryEnd - at)));
  }

  #giveBack(length) {
    this.#bytes(this.at, length).set(original.subarray(0, length));
  }
}

/** For programs that our own library has changed */
export class StackSaver extends Saver {
  /** Global with the end of the saved stack */
  #top = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
  /** The exception that takes the program apart */
  #save = new WebAssembly.Tag({ parameters: [] });
  imports = { stack_top: this.#top, save: this.#save };

  begin() {
    this.lend();
    this.#top.value = this.at;
    throw new WebAssembly.Exception(this.#save, []);
  }

  isSave(error) {
    return error instanceof WebAssembly.Exception && error.is(this.#save);
  }

  /** Runs the program. Returns its state if it was saved, and nothing if it ended. */
  run(entry) {
    try {
      entry();
    } catch (error) {
      if (!this.isSave(error)) throw error;
      return this.collect(this.#top.value - this.at);
    }
  }

  rebuild(state) {
    this.put(state);
    this.#top.value = this.at + state.stack.length;
    return this.run(this.exports['cauldron.continue']);
  }
}

/** For programs that Binaryen's Asyncify has changed. Only for comparison. */
export class AsyncifySaver extends Saver {
  begin() {
    this.lend();
    new Uint32Array(this.memory.buffer, this.at, 2).set([this.at + 8, this.memoryEnd]);
    this.exports.asyncify_start_unwind(this.at);
    // The program now returns out of all its functions.
  }

  run(entry) {
    entry();
    if (this.exports.asyncify_get_state() !== 1) return undefined;
    this.exports.asyncify_stop_unwind();
    const [end] = new Uint32Array(this.memory.buffer, this.at, 1);
    return this.collect(end - this.at);
  }

  rebuild(state) {
    this.put(state);
    // The start of the data moves along if the memory has grown.
    const end = this.at + state.stack.length;
    new Uint32Array(this.memory.buffer, this.at, 2).set([end, end]);
    this.exports.asyncify_start_rewind(this.at);
    return this.run(this.exports._start);
  }

  arrived() {
    this.exports.asyncify_stop_rewind();
    super.arrived();
  }
}
