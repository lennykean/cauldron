# Rust programs on wosix

The [`cauldron` command](../../cli/README.md) is a Rust program. When it lists containers, it opens a Unix socket to the engine and writes the result to the terminal. This port of Rust's standard library lets the command do both as a WebAssembly (Wasm) program inside Cauldron.

The port uses [wosix](../../docs/how-it-works/kernel.md#wosix), the interface Cauldron gives Wasm programs for files, processes and sockets. See the [bundled tools build](../../cli/tools/build.ts) for how Cauldron compiles the client.

## Build a Cargo package

After the [development setup](../../docs/development/README.md#build-requirements), run the following commands from the repository root. The first build prepares the standard library and can take one to five minutes.

```sh
kernel/rust-std/build.sh PACKAGE-FOLDER OUTPUT.wasm
```

[build.sh](build.sh) uses link-time optimization, `opt-level = "z"` and `wasm-opt`. It strips function names by default. Set `NAMES=1` to retain them in stack traces, or `OPT_LEVEL=3` to favor speed over size. For a package with several binaries, append `--bin NAME`.

## Run and test programs

[cargo.sh](cargo.sh) passes Cargo options through and selects the `wasm32-wosix-linux-musl` target.

```sh
kernel/rust-std/cargo.sh test --manifest-path PACKAGE/Cargo.toml
```

`run` and `test` use [run.mjs](run.mjs) to start a container under Baba Yaga in Node.js. The runner connects the terminal, standard streams and signals, and returns the program's exit code. It passes through environment variables with adjustments for the container, including `PATH=/bin`. The program can reach servers on the development computer at `host.docker.internal`.

The runner supplies no shell. Set `WOSIX_FOLDER=PATH` to copy a folder into the container at the same path, including any wosix programs the package needs to launch. The runner forwards connections to Unix sockets in that folder. When the program exits, the runner writes new and changed files back to the original folder. Deleting a file in the container leaves the original in place.

## Standard library and crate support

| Feature | Support |
|---|---|
| Arguments, environment, folders, files, links, permissions, times | [test/run.ts](test/run.ts) compares program output with Linux line by line |
| `HashMap`, `Instant`, `SystemTime`, `sleep`, standard input and output | The same |
| `std::process::Command`, pipes, exit codes, and signals through `libc` | The same |
| Unix, TCP and UDP sockets, and looking up names | The same |
| Crates that use `libc` | They get our version of it. `nix`, `rustix`, `crossterm`, `socket2`, `signal-hook`, `tempfile`, `clap`, `regex` and `ureq` build and run |
| `tokio` with one thread | Sockets, time, signals and processes. Its functions for files need threads |
| Packages with C code | `cc` uses the compiler of our C library. The port has no C++ library |
| `cargo test` | Each test runs in a process of its own, one after the other. Documentation examples are skipped because rustdoc can test them only on built-in targets |

### Limitations

- Threads are unavailable. `thread::Builder::spawn` returns an error, and `thread::spawn` panics. Locking a `Mutex` twice on the same thread also panics.
- `Command` uses `posix_spawn`. Selecting another user, groups or root directory or using `pre_exec` requires `fork` and returns an error. The standard library avoids `fork` to reduce program size and run time.
- `libc::fork` uses the [same implementation as C](../libc/port/src/process/wasm32/wosix_fork.c).
- Missing calls such as `getsid` fail with `ENOSYS`. The [musl port](../libc/port/src/misc/wasm32/wosix_system.c) implements `setitimer` for `ITIMER_REAL` through [`wosix_1.alarm`](../wosix/reference.md#alarm). Other timer types return `EINVAL`. See the [wosix call reference](../wosix/reference.md) for the supported operations and their errors.
- Panics print their message and end the program with SIGABRT. Nothing can catch them, and there are no backtraces.
- Too much recursion ends the program with SIGSEGV. Linux prints a message and uses SIGABRT.
- Target selection uses `target_os = "linux"` and `target_env = "musl"` for the musl port. The family is `unix` because many crates omit processes, files and sockets for the `wasm` family. To select this port, use `cfg(target_vendor = "wosix")`. The following entry in `Cargo.toml` prevents rustc from warning about that name on other targets.

  ```toml
  [lints.rust]
  unexpected_cfgs = { level = "warn", check-cfg = ['cfg(target_vendor, values("wosix"))'] }
  ```
- Vectored reads only fill the first buffer, which every system may do.

## Rust target and toolchain

- [wasm32-wosix-linux-musl.json](wasm32-wosix-linux-musl.json) describes the target. The options for the linker are those of [wosix-cc](../libc/wosix-cc).
- [patches/](patches) change a copy of the library's sources. Each patch says why it is there.
- [sysroot.sh](sysroot.sh) puts all this together in `.cache/rust-std/`, with the C library of [../libc](../libc). It leaves the shared Rust toolchain alone.
- [rustc](rustc) is a small script around the real rustc. It selects our standard library, gives every package our version of the crate `libc`, and sets options for `rustix` and `mio`. [linker](linker), [cc](cc) and [rustdoc](rustdoc) are scripts of the same kind.

## Binary sizes and startup times

These measurements record an earlier build. Sizes are in bytes. The second-to-last row shows the settings used by `build.sh`.

| | Hello world | The same with gzip | The command `cauldron` | The same with gzip |
|---|---|---|---|---|
| `cargo build --release` | 63,615 | 26,574 | | |
| `opt-level = "s"`, LTO | 51,370 | 22,754 | 994,036 | 387,259 |
| and `wasm-opt -Oz` | 44,084 | 21,125 | 877,719 | 371,704 |
| `opt-level = "z"`, LTO and `wasm-opt -Oz` | 44,056 | 21,112 | 739,186 | 324,758 |
| and no places in the source for panics | 41,932 | 20,510 | 715,101 | 315,569 |

The last row needs `-Zbuild-std`, which builds the standard library again for each package. That is not worth 3 %. Of the 44 KB, a third is the C library, mostly `malloc`. The rest is formatting, and what a panic needs to say what happened. In `cauldron`, 71 % of the code is its own.

The startup measurements used Chrome 159 on a busy PC.

| | To compile it | The first start, with everything | Half of the later ones take less than |
|---|---|---|---|
| Hello world, 44 KB | 0.3 ms | 3.1 ms | 0.14 ms |
| `cauldron --version`, 1.08 MB | 1.8 ms | 8.1 ms | 0.20 ms |

## Tests

The [Linux comparison](test/run.ts) needs an additional Rust target. After project setup, run `. tools/env.sh` and `rustup target add aarch64-unknown-linux-musl` from the repository root.

For uncached Linux results, Docker must be able to run the arm64 binaries in `127.0.0.1:5001/library/alpine`. On macOS, [tools/vm.sh](../../tools/vm.sh) starts the project VM and its registry mirror. On Linux, make that image available under the same name in the `cauldron` Docker context. The test uses this address directly and caches Linux output in `.cache/tests/rust-std`.

| Command | Purpose |
|---|---|
| `node kernel/rust-std/test/run.ts` | Builds the programs in [test/src/bin](test/src/bin) for wosix and Linux. Compares their output under Baba Yaga with Linux results or, for wosix-specific cases, the expected text in the test |
| `node --test kernel/rust-std/test/runner.test.ts` | Runs one program on this PC and with `run.mjs`, and compares what they do |
| `node kernel/rust-std/test/headers.ts` | Compares sizes, fields, constants and function types in the `libc` crate with the C library headers |

## Update the Rust patches

Each set of patches targets one version of Rust. If one of them does not apply any more, `sysroot.sh` says so and builds nothing. They are the output of `git diff --no-prefix` in the folder `library` of Rust's sources, with a text before it that says why. After a change, run all three tests.
