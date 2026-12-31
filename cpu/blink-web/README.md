# Blink benchmarks in Chrome

These benchmarks measure how fast the [Blink x86-64 interpreter](https://github.com/jart/blink) runs Linux programs in Chrome compared with Docker. Cauldron uses [its own emulator](../README.md) for [Linux programs](../../docs/how-it-works/programs.md). For measurements of Cauldron itself, use the [runtime tests](../../tests/README.md#compare-run-times).

The suite uses Emscripten to compile Blink to WebAssembly (Wasm).

## Reproduce the benchmarks

Use Node.js, Docker with a Linux x86-64 environment and Chrome. Docker must build x86-64 binaries and export x86-64 image files. A Docker VM that emulates x86-64 also adds emulation time to the baseline.

Run the commands in `cpu/blink-web/`. [Setup](scripts/setup.mjs) downloads and verifies Blink, builds Docker images, exports the Alpine, Python and Node.js file systems and builds the test programs and Wasm modules. Use `--rebuild` to recompile after editing a patch or benchmark.

```sh
node scripts/setup.mjs
```

The [launcher](scripts/chrome.mjs) uses a temporary headless Chrome profile. Set `CHROME` to the executable path if needed. On Windows the [launcher limit](scripts/limited.ps1) is 1,500 MB. Elsewhere, use a container with a memory limit.

**The [benchmark runner](scripts/bench.mjs) overwrites JSON files in `results/`**, including tracked files. Use a disposable checkout or copy the results before repeating a run. The file name includes the builds and workload sets but omits filters and run counts.

```sh
node scripts/bench.mjs compute startup loop
node scripts/bench.mjs fork node imports
node scripts/bench.mjs compute startup --build stock,single,threads --runs 3
node scripts/bench.mjs compute startup --reference
```

[Workloads](bench/workloads.js) define the commands, timers and run counts. Use `--only alu,sieve` with `compute` to select individual measurements. Use `--browser-only` to skip Docker timings. With `--reference`, Docker runs native Blink with its JIT or interpreter and with direct or checked memory. That comparison needs no browser.

## Reading the results

Check the log for nonzero program exits before using the timings. The runner can include failed browser runs in the results. The table reports median times and divides the browser median by the Docker median. Startup tests time the whole process. Compute and loop tests time the work inside it.

Each [browser run](web/run.js) gets a new worker. Wasm compilation, worker startup, instantiation and file system setup are separate from program execution. “Memory MB” measures the Wasm heap. A browser also needs space for the image archive and workers.

## Wasm builds and limits

All [browser builds](scripts/build.sh) disable Blink's native JIT, sockets, backtraces and disassembler. The [patches](patches/) change instruction dispatch, memory access and system calls, including [eventfd](src/eventfd.js) for Node.js.

| Build | Use |
|---|---|
| `single` | Default patched interpreter with one thread and software page tables |
| `stock` | Single-threaded interpreter without the patches |
| `stats` | Single-threaded build with instruction counters |
| `threads` | Emscripten pthreads with eight workers |
| `proxied` | Runs `main` on a pthread so the main worker can handle calls while the program blocks. The `node` workloads select this build. |
| `fork` | The `fork` workload selects this build. The [fork implementation](src/fork.js) copies memory, runs the child to completion and restores the parent in the same worker. Parent and child cannot run concurrently. |
| `direct` | Maps guest addresses directly into Wasm memory. The [mapping](patches/0013-direct-memory-experiment.patch) cannot enforce page protection. |

## Interpreter tests and demo

Run [Blink's tests](scripts/check.mjs) in Node.js inside Docker. Check the printed pass count and failure list. Individual failures do not set the runner's exit status. Append a test name from `bench/bin/tests/` to see its output on failure.

```sh
node scripts/check.mjs proxied
```

To run the [fault checks](bench/fault.c) under [Node.js in Docker](scripts/try-node.mjs), use a POSIX shell. Each line reports `SIGSEGV` or `nothing happens`.

```sh
PROGRAMS=fault node scripts/try-node.mjs single - /bench/fault
PROGRAMS=fault node scripts/try-node.mjs direct - /bench/fault
```

For the [interactive demo](web/index.html), run `node scripts/serve.mjs`, open the printed local address in Chrome and stop the server with Ctrl+C.
