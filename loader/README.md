# WebAssembly loader tests

This directory tests a way to interrupt and resume WebAssembly (Wasm) programs. The standalone loader rewrites the program's instructions so a [test kernel](web/kernel.js) can interrupt a loop, deliver a signal or save a process. The [browser tests](web/tests.js) check that Lua and SQLite produce the same output after repeated saves and restores in new workers.

Cauldron itself uses a [different loader](../machine/src/wasm-program.ts). It prepares shared memory and defers the start function while leaving the instructions unchanged. For the behavior of programs in containers see [Baba Yaga and wosix](../docs/how-it-works/kernel.md#wosix) and [saving kernel state](../kernel/README.md#saving-kernel-state).

## Build and benchmark the loader

Use Node.js and Docker from the [development setup](../docs/development/README.md#build-requirements). The browser tests require Chrome. Run the commands in `loader/`. Set `CHROME_PATH` to the Chrome executable if the [launcher](scripts/lib/chrome.mjs) cannot find it.

```sh
npm ci
npm run build
npm test
```

The [build](scripts/build.mjs) runs the Rust tests, writes `build/loader.wasm` and compiles the [test programs](programs/build.sh) in Docker. It caches toolchain images and Cargo volumes under names starting with `cauldron-loader-`. Use `npm run build -- tool` or `npm run build -- programs` to rebuild one part.

**Benchmarks write to tracked files in `results/`.** Back up any results before running another comparison. The [benchmark runner](scripts/bench.mjs) appends runs with matching inputs and options. A change to either, or `--fresh`, replaces the file for that set.

| Command | Measurement |
|---|---|
| `node scripts/bench.mjs main` | Run time and size for the original program, check-ins, Rust stack saving, Binaryen Asyncify and Binaryen optimization |
| `node scripts/bench.mjs checks` | Cost of different check locations, flag locations, load widths and branch hints |
| `node scripts/latency.mjs` | Time from setting the flag to the next check-in |
| `node scripts/fork-cost.mjs` | Time until parent and child continue, with and without spare workers |
| `node scripts/loader-time.mjs` | Time to rewrite each program in Chrome |
| `node scripts/limits.mjs` | Number of Wasm memories that fit in a page |
| `node scripts/asyncify-limits.mjs` | Support for tail calls and exception formats in the Rust loader and Asyncify |

To limit either [benchmark set](scripts/lib/variants.mjs) to two programs, append `--programs=lua,sqlite`. The runner caches the compiled variants in `build/variants/` and prints timing and size ratios relative to the original program.

## Process control tests

`npm test` runs each case in headless Chrome with the flag in program memory and again with separate flag memory. To run only tests whose names contain `fork`, use `npm test -- fork`. The runner prints a pass count and fails if no test matches.

- **Interrupts.** Check the result of an interrupted loop, deliver signals during direct and indirect recursion, and pause and continue a worker.
- **Fork.** Compare parent and child results after nested calls, a Lua sort, tail calls and a signal handler. The test kernel allows a fork inside a handler. The [wosix C library](../kernel/libc/port/src/process/wasm32/wosix_fork.c) returns `EAGAIN` there.
- **Restore.** Compare output after moving a process between workers, including programs that use C++ exceptions.
- **Validation.** Reject malformed modules, multiple memories and reserved names. Check that applying the loader to itself preserves its output.

## Loader implementation

[web/loader.js](web/loader.js) passes the original Wasm bytes to the [Rust library](src/lib.rs) and compiles the result. The library validates the input, locates loops and recursive calls, and adds code to save the stack only where requested.

```mermaid
---
title: Preparing a Wasm program for a test worker
---
flowchart TD
    A["Compiled program"] --> B["Validate and analyze calls"]
    B --> C["Insert check-ins"]
    C -->|Stack saving enabled| D["Add code to save and resume"]
    C -->|Checks only| E["Compile in Chrome"]
    D --> E
    E --> F["Run in a worker with the test kernel"]
```

### Check-ins

A check-in reads a flag. When the flag is set, the program calls the test kernel. The example shows the comparison variant with the flag at address 0 in program memory.

```wat
i32.const 0
i32.atomic.load8_u
if
  call $checkin
end
```

- Default placement uses `entry=cycles,loops=all`. The loader places checks on recursive paths in the [call graph](src/plan.rs). Loops get their own checks.
- Default flag location uses `flag=flags`. The test kernel assigns each process an offset in a separate shared memory.
- Comparison runs use `flag=program:0`. This makes the program's memory shared. The loader rejects a flag that overlaps known program data. A program can clear a flag in its own memory, so this setting cannot reliably enforce a pause.

### Saving the stack

The browser hides a Wasm program's call stack. To continue after `fork`, the child needs to recreate the calls in progress. The [loader](src/emit.rs) emits two versions of each affected function. The normal version saves its state on a Wasm exception. The second reads that state back and resumes at the saved call.

The [stack saver](web/stack-saver.js) temporarily borrows up to 1 MiB at the end of program memory. It copies the saved stack and globals out and restores the original contents before execution continues. The test kernel keeps its state in a separate memory.

The browser wrapper defaults to `save=fork`, which targets `wosix_1.fork`. `save=calls` includes wosix and WASI calls. `save=anywhere` also allows saving at check-ins. The Rust library alone defaults to `save=never`.

For a program whose stack cannot be saved, [the library](src/rewrite.rs) can return a module with just the check-ins. Check `report.meta.savesStack` and `report.stack.refused` for the outcome. [options.rs](src/options.rs) defines the complete set of options.

### Program imports and exports

| Name | Use |
|---|---|
| `cauldron.checkin` | Import called when the flag is set |
| `env.memory` | Program memory supplied by the kernel, including when the original program defined its own memory |
| `cauldron.flags` and `cauldron.flag` | Shared flag memory and the offset of the flag for this program |
| `cauldron.stack_top` and `cauldron.save` | Mutable global and exception tag for stack saving |
| `cauldron.continue` | Rebuilds a saved stack |
| `cauldron.run_handler(function, signal)` | Runs a signal handler |
| `cauldron.save_globals(address)` and `cauldron.restore_globals` | Copy the program's global variables |
| `asyncify_...` | Binaryen's functions for the Asyncify comparison |
| `cauldron.start` | The program's start function, if present. A restored instance skips initialization |

With `grow=on`, the loader redirects `memory.grow` to `cauldron.grow`. The [process worker](web/process-worker.js) calls the memory's `grow` method. [tests/loader.rs](tests/loader.rs) checks the rewritten imports.

## Test limits

- The kernel implements only the calls the tests need. The suite covers single-threaded C, C++ and Rust programs. It does not test Go or multithreaded programs.
- A check-in cannot interrupt a single Wasm instruction, including a large memory copy or fill.
- `fork` omits changes to function tables and globals that hold references. See `report.unsavedGlobals`.
- The [Asyncify comparison](web/asyncify.js) rejects tail calls and the newer Wasm exception format.

<!-- table: main-time -->
<!-- end -->
<!-- table: main-size -->
<!-- end -->
<!-- table: placement -->
<!-- end -->
<!-- table: check -->
<!-- end -->
<!-- table: latency -->
<!-- end -->
<!-- table: saving -->
<!-- end -->
<!-- table: loader-time -->
<!-- end -->
<!-- table: fork-cost -->
<!-- end -->
<!-- table: idea -->
<!-- end -->
