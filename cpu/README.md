# arm64 and x86-64 CPU emulation

[Documentation](../docs/README.md) / [Source guide](../docs/development/components.md)

The [CPU emulator](../docs/how-it-works/programs.md) executes arm64 and x86-64 machine instructions from Linux executables in container images. Cauldron loads it on a [program worker](../machine/src/program-worker.ts). A compiled application and a language interpreter use the same execution path. When either issues a system call such as `read` or `write`, the emulator passes it to the [Baba Yaga kernel](../docs/how-it-works/kernel.md).

## Execution and system calls

- [Program loading](crates/linux/src/loader.rs) maps the executable and any interpreter named in its ELF headers, then prepares the initial stack.
- [Engine selection](crates/emulator/src/engine.rs) chooses the interpreter for x86-64. For arm64, the [dispatcher](crates/translate/src/dispatcher.rs) combines interpretation with translation of frequently executed code to WebAssembly (Wasm). See [interpretation and translation to Wasm](../docs/machine.md#interpretation-and-translation-to-wasm).
- [System call handling](crates/linux/src/calls.rs) handles operations on the program's own memory and registers, including `mprotect`. For file reads and writes, the emulator calls the kernel's `linux_1.call`. The [Linux call table](../docs/linux-calls.md) lists the handler and limitations for each call.

## Build the emulator

Follow the [development setup](../docs/development/README.md#build-requirements) and start in the repository root. The build also links the emulator at several addresses for programs with different [memory layouts](../docs/machine.md#process-memory-layout).

```sh
node cpu/build.mjs
(cd cpu && cargo test --workspace)
```

The build produces `cpu/dist/{emulator,translator}.wasm` and the additional emulator variants. Use `node cpu/build.mjs --names` to retain function names for stack traces and profiles. The Cargo command runs the unit tests and, on arm64, compares the interpreter with the host CPU.

## Validate arm64 instructions on hardware

The hardware tests require an arm64 processor. On another architecture, use `--from=FILE` to replay a recording from `--save=FILE`. Without a recording, `replay.mjs` exits without comparing instructions on that architecture. See [x86-64 validation](crates/x64-check/README.md) for the separate interpreter tests.

The [hardware tests](crates/arm64/tests/hardware) compare random instructions on the CPU and in the interpreter. A full run uses at least 100,000 instructions per class. The replay compares recorded results with both the Wasm interpreter and translated code. Chrome runs a 2% sample by default.

```sh
node cpu/test/translate/replay.mjs                     # All instruction classes
node cpu/test/translate/replay.mjs --list fp_ vector_  # Selected classes and missing translation rules
node cpu/test/translate/replay.mjs --chrome            # Replay in Chrome
```

Wasm may return any NaN when the result of a calculation is not a number. In this build, it is one that no arm64 CPU would have, so that it is noticed when it gets into a register.

Translated code calculates flags late, keeps registers in local variables and joins blocks. Whole-program tests exercise these optimizations with loops, calls, jumps, jump tables, atomics, tagged addresses and self-modifying code. `programs.bin` records the results for registers, flags, data and code after running each program on a real CPU.

```sh
node cpu/test/translate/programs.mjs                        # Check all entries with recorded results
node cpu/test/translate/programs.mjs --chrome --seconds=60  # Run for up to a minute in Chrome
node cpu/test/translate/programs.mjs --only=1234            # Show details if this program fails
```

The [replay](test/translate/program-runs.mjs) skips entries marked with zero, including when you select one with `--only`. Of the 20,000 entries in the checked-in `programs.bin`, 66 are marked this way, leaving 19,934 comparisons. Check the `programs` count in the summary. For example, `--only=839` reports `ok` with `"programs":0`. The `--only=1234` example runs one comparison.

The generator skips instructions for which the manual allows several results. The [recorder](crates/arm64/examples/programs/main.rs) writes a zero if the interpreter reaches its step limit or accesses memory outside the program's code and data.

Recording results with `--count` or `--record` requires an extra Rust target. After project setup, run `. tools/env.sh` and `rustup target add aarch64-unknown-linux-musl` from the repository root. The [recording script](test/translate/programs.mjs) runs the binary directly on arm64 Linux. On other hosts it needs Docker with support for `linux/arm64` and the Alpine image. It uses `CAULDRON_MIRROR` when set.

To try a new range, use `node cpu/test/translate/programs.mjs --first=100000 --count=50000`.

After changing the generator in `crates/trial/src/program`, `node cpu/test/translate/programs.mjs --record` replaces the checked-in `programs.bin`.

## Compare translated code with the interpreter

The interpreter and the translator run the same program. Each time a region returns, the registers, flags and memory must match.

```sh
node cpu/test/build-trial.mjs                             # Build cpu/dist/trial
node cpu/test/translate/random.mjs --seconds=60           # Random programs
node cpu/test/translate/random.mjs --seconds=60 --chrome  # The same in Chrome
node cpu/test/translate/random.mjs --only=1234            # Show details if this program fails
node cpu/test/translate/growth.mjs                        # Atomic access after another thread grows memory
```

- `crates/trial` is a module with the interpreter and the translator, but without Linux. It generates random programs with loops, branches, functions that call each other and jumps to arbitrary addresses.
- The tests use private and shared mode, code that changes, very short loops, and calls with little room on the stack.

`JIT=0 node cpu/test/mock-kernel.mjs ...` runs a program with the interpreter alone. Compare it with the same run without `JIT=0` to isolate differences in translation. Both runs use a [kernel stand-in](test/mock-kernel.mjs). The [kernel comparison tests](../kernel/README.md#kernel-debugging-and-diagnostics) exercise Baba Yaga.

## CPU benchmarks

The [benchmark script](bench/run.mjs) requires a Mac with Apple silicon and Apple Command Line Tools targeting arm64. Before filtering benchmarks by name, the script runs `xcrun clang` to compile the Arm NEON code in `numbers.c` for the native build. It uses the project's Clang and LLD for arm64 Linux. Build the trial modules first.

```sh
node cpu/test/build-trial.mjs
node cpu/bench/run.mjs
```

The benchmark compares the native programs with translated arm64 code in Node.js. Add `--chrome` to run the translated code in a Chrome worker or `--interpreter` to include interpreter timings.
