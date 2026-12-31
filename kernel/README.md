# Baba Yaga Linux compatibility layer

[Documentation](../docs/README.md) / [Source guide](../docs/development/components.md)

[Baba Yaga](../docs/how-it-works/kernel.md) is Cauldron's Linux compatibility layer, mapping Linux system calls onto the browser runtime (internal code and paths call it the kernel). It gives programs in containers access to files, processes, terminals and sockets. When you run a script you saved in the editor, Baba Yaga handles the program's [file reads](../docs/how-it-works/kernel.md#reading-the-saved-file).

The runtime loads `babayaga.wasm` on each worker that runs a program. All those workers share the same kernel state. The program's format determines how it asks the kernel to do something.

- Linux executables use the [CPU emulator](../cpu/README.md), which passes calls such as `read` to [`linux_1.call`](babayaga/src/linux/mod.rs). The [Linux call table](../docs/linux-calls.md) lists support, differences from Docker and calls the emulator handles itself.
- WebAssembly (Wasm) programs built for [wosix](../docs/how-it-works/kernel.md#wosix) import named functions such as `wosix_1.read`. This directory includes the [musl port](#musl-port), [Rust standard library](rust-std/README.md) and [BusyBox build](#busybox-build-and-alpine-compatibility) for that interface.

Follow a call through the [kernel implementation](#kernel-implementation), find the [source directory](#kernel-source-directories) or check the [development rules](#kernel-development-rules) before changing a handler.

## Build and test the kernel

Run these commands in `kernel/`. The kernel scripts require Node.js 24.2 or later and the tools selected by `../tools/env.sh`. See [build requirements](../docs/development/README.md#build-requirements) for the full project. Comparisons with Linux require Docker. The test suites use [tools/limit.ts](../tools/limit.ts) for resource limits and [tools/chrome.ts](../tools/chrome.ts) for browser tests.

```sh
npm install
(cd ../machine && npm ci)  # Dependencies for the browser tests
npm run build
npm test                   # Node.js followed by headless Chrome
```

`npm run build` runs `./build-kernel.sh` for the kernel, `./build-programs.sh` for the C library and test programs, and `./build-busybox.sh` for BusyBox and its shell. The kernel takes a few seconds to build. The first BusyBox build can take several minutes.

For the Linux comparison, build the Linux binaries in Docker before running the tests.

```sh
npm run build:all
npm run test:linux
```

**Use an isolated Docker Engine for the BusyBox comparison.** From `kernel/`, run `. ../tools/env.sh` and check that the selected context (`colima-cauldron` on macOS or `cauldron` on Linux) points to the project's own engine. If `cauldron-kernel-alpine:3.25.1` is missing, the [test setup](test/compare/alpine.mjs) pulls `alpine:3.25.1`, tags it with the project name and removes the `alpine:3.25.1` tag, even if that tag existed before the test.

| Other command | Purpose |
|---|---|
| `npm run test:node` | Run only the Node.js tests |
| `npm run test:tools` | Compare BusyBox with Alpine 3.25.1 |
| `npm run bench` | Measure system call times in Chrome |
| `npm run serve` | Serve a page with a terminal and BusyBox tools |

To run a pipeline and interrupt a loop, use `npm run try -- "echo hello | cat" "spin" "^C"`.

## Supported system calls and features

### wosix calls

wosix is the interface Cauldron provides to programs built for WebAssembly. A tool can ask the kernel to read a file by importing a named function rather than issuing a Linux system call.

The [wosix call reference](wosix/reference.md) is generated from [wosix.toml](wosix/wosix.toml) and lists every call, its arguments, return values, errors and [structure layouts](wosix/reference.md#structures) used by the kernel and the C and Rust bindings.

- **Processes** `spawn` `exec` `exit` `fork` `vfork` `wait` `getargs` `getpid` `getppid` `getpgid` `setpgid` `setsid`
- **Users** `getuid` `geteuid` `getgid` `getegid` `getgroups`
- **Signals** `kill` `sigaction` `sigprocmask` `sigsuspend` `alarm`
- **Open files** `openat` `close` `read` `write` `pread` `pwrite` `lseek` `ftruncate` `fsync` `dup` `dup3` `fcntl` `pipe2` `poll`
- **File system** `fstat` `fstatat` `faccessat` `getdents` `mkdirat` `unlinkat` `renameat` `linkat` `symlinkat` `readlinkat` `fchmodat` `fchownat` `utimensat` `mknodat` `statvfsat` `chdir` `fchdir` `getcwd` `umask`
- **Terminal** `tcgetattr` `tcsetattr` `tcgetpgrp` `tcsetpgrp` `tcgetwinsize`
- **Time** `clock_gettime` `clock_nanosleep`
- **Sockets** `socket` `socketpair` `bind` `listen` `accept4` `connect` `sendmsg` `recvmsg` `shutdown` `getsockopt` `setsockopt` `getsockname` `getpeername`

### Kernel services

- Processes and signals include process groups, sessions, orphan adoption by process 1, `exec` in place, signal handlers (`SA_SIGINFO`, `SA_RESTART`, `SA_RESETHAND`, `SA_NODEFER`, `sigsetjmp` and `siglongjmp`) and [termination on fatal signals](#stopping-a-program). Threads in a process share its Wasm memory. Each running thread has a worker.
- Terminals pair a master and a slave in [terminal.rs](babayaga/src/terminal.rs). [discipline.rs](babayaga/src/discipline.rs) handles line editing, echo and flow control. The [terminal interface](../docs/machine.md#terminals) also supports packet mode, sessions, foreground groups and hangups. The Linux comparison tests exercise random settings, keys, reads and writes.
- File systems implement the [`FileSystem` trait](../images/crates/file-system/src/lib.rs) described in [the file system reference](../docs/file-systems.md). [memory_files.rs](babayaga/src/memory_files.rs) supports directories, hard links, symlinks, modes, owners, setuid/setgid/sticky bits, timestamps, unlinked but open files, holes, extended attributes and a `tmpfs` limit. [devices.rs](babayaga/src/devices.rs) and [pts.rs](babayaga/src/pts.rs) provide `/dev` and `/dev/pts` alongside the container's root file system.
  - For [directory operations](../docs/file-systems.md#filesystem-operations), `lookup` handles `.` and `..`. Each successful lookup needs a matching `release` except for the permanently held root. `list` orders entries by name bytes and the [kernel](babayaga/src/files/list.rs) adds `.` and `..`.
  - The kernel passes `now: Time` to `write`, `create`, `link`, `remove` and `rename`. Writes use `Position::At(u64)` for a fixed offset and `Position::End` for atomic `O_APPEND`. The [removal checks](babayaga/src/names.rs) use `is_directory` to distinguish `unlink` on a directory (`EISDIR`) from `rmdir` on a file (`ENOTDIR`).
- `/proc` and `/sys` expose process and resource data for `ps`, `top`, `free`, `lsof` and `sysctl`. Java, Go and Node read limits from `/sys/fs/cgroup`. [proc/](babayaga/src/proc/mod.rs) and [sys/](babayaga/src/sys/mod.rs) generate contents on demand through [generated.rs](babayaga/src/generated.rs). Some [hardware and Linux counters](../docs/machine.md#proc-sys-and-limits) report zero.
- Sockets include Unix sockets, TCP, UDP, ping and netlink queries about interfaces. Linux and wosix share [sockets/](babayaga/src/sockets/mod.rs) and [gossamer/](babayaga/src/gossamer/mod.rs). A Unix socket can connect to JavaScript, as it does when `cauldron` reaches the engine. See [container networking](../docs/networking.md) and the [Gossamer host interface](../docs/machine.md#gossamer-host-interface).
- Pausing and saving use [attention.rs](babayaga/src/attention.rs). An emulated program can resume from a saved copy. A native Wasm program can resume in place after a pause, but restoring a [saved copy](#saving-kernel-state) ends it.

### Programs built for wosix

The musl 1.2.6 port provides static `libc.a` and `crt1.o` for `wasm32-unknown-unknown` through `wosix-cc`. [rust-std/](rust-std/README.md) builds compatible Cargo packages with the Rust standard library.

The WebAssembly build of BusyBox provides the applets enabled in [busybox/tools.config](busybox/tools.config) (built without `fork`) and a separate [ash shell](#busybox-ash-shell). The [test launcher](programs/launch.c) supports pipelines, redirections (`<`, `>`, `>>`, `2>`, `2>&1`), lists (`;`, `&&`, `||`, `&`), `cd` and `exit`. It starts programs with `posix_spawn`. The [bundled terminal](../cli/terminal/README.md) uses a Linux build of BusyBox by default.

The wosix interface lacks threads, shared `mmap`, `setuid`/`setgid`, creation of terminals (`posix_openpt`) and `inotify`.

## musl port

Many C programs call the standard library to work with files, memory and threads. This port of musl lets those programs use [wosix](#wosix-calls) when compiled to WebAssembly.

- [libc/VERSION](libc/VERSION) pins musl 1.2.6 by URL and SHA-256. Alpine 3.25.1 uses the same release.
- [libc/build.sh](libc/build.sh) unpacks the upstream tarball, applies the patches in `libc/patches/`, overlays our wasm32 files from `libc/port/`, and builds `libc.a`, `crt1.o`, headers, and `wosix-cc`. [libc/sysroot.sh](libc/sysroot.sh) does this if something changed, and prints where the result is. All worktrees share it.
- **Patches in `libc/patches/`**
  1. [0001-no-cancellation.patch](libc/patches/0001-no-cancellation.patch): adds `SYSCALL_NO_CANCEL` in `src/internal/syscall.h` so cancellable syscalls expand to constant-number inline dispatch instead of routing through a runtime switch (which would force every wasm module to import every wosix call).
  2. [0002-sigsetjmp.patch](libc/patches/0002-sigsetjmp.patch): defines `_setjmp`, `_longjmp` and `sigsetjmp` around `setjmp`/`longjmp` in `include/setjmp.h`, because clang's wasm SjLj lowering only recognizes direct `setjmp` calls.
  3. [0003-spawn-in-foreground.patch](libc/patches/0003-spawn-in-foreground.patch): declares `posix_spawn_file_actions_addtcsetpgrp_np` in `include/spawn.h` (matching glibc) so launchers and shells can move a new process into the terminal foreground before it starts.
  4. [0004-vfork.patch](libc/patches/0004-vfork.patch): makes `vfork` a macro around `setjmp` in `include/unistd.h`. The other half is in `src/process/wasm32/vfork.c`.
- The wasm32 port in `libc/port/` includes `crt1.c` and [syscall_arch.h](libc/port/arch/wasm32/syscall_arch.h), which maps musl's Linux system call numbers to named `wosix_1.*` imports.
  - Private `mmap`/`mremap`/`munmap` use `memory.grow`.
  - The port provides `posix_spawn` and `fork`. The latter uses Binaryen's Asyncify to unwind the stack and rebuild it in both processes.
  - `setjmp`/`sigsetjmp` use Wasm exceptions. [wosix-cc](libc/wosix-cc) links with `--table-base=3` to reserve `SIG_DFL` (0), `SIG_IGN` (1) and `SIG_HOLD` (2).
  - Other features include `ioctl`/`termios`, `select`/`pselect`, `memcpy`/`memset`/`memmove` via bulk memory, and math builtins.

## BusyBox build and Alpine compatibility

The [bundled terminal](../cli/terminal/README.md) uses a Linux build of BusyBox by default. This directory also provides a WebAssembly version so the kernel tests can compare shell commands with Alpine. To use that version when building the [bundled tools](../cli/tools/build.ts), set `BUSYBOX` to the folder containing the Wasm programs.

- [busybox/VERSION](busybox/VERSION) pins BusyBox 1.38.0 by URL and SHA-256. Alpine 3.25.1 uses the same release.
- [busybox/build.sh](busybox/build.sh) builds GPL-licensed BusyBox as two separate programs, `build/busybox.wasm` and `build/sh.wasm`. No BusyBox code is copied into `babayaga/` or `libc/`.
- `busybox.wasm` contains the tools and `sh.wasm` contains the [BusyBox ash shell](#busybox-ash-shell). [busybox/programs.sh](busybox/programs.sh) builds both if something changed, and prints where they are. All worktrees share them.
- **Patches in `busybox/patches/`**
  1. [0001-no-vfork.patch](busybox/patches/0001-no-vfork.patch): replaces `vfork()` in `spawn()`, `fork_transformer()`, and `vfork_compressor()` with `posix_spawnp()` (`CONFIG_NOMMU=y`), enabling `xargs`, `find -exec`, and `tar -z`/`-j` without `fork`.
  2. [0002-completion-by-programs.patch](busybox/patches/0002-completion-by-programs.patch): lets a program complete its own arguments when you press Tab. `/etc/completion/NAME` holds the command to ask, for example `docker __completeNoDesc`. The protocol is the one of cobra, a library that many programs in Go use.
  3. [0003-signals-in-loops.patch](busybox/patches/0003-signals-in-loops.patch): lets Ctrl-C and `trap` end a loop that makes no calls, such as `while :; do :; done`.
  4. [0004-timeout-without-fork.patch](busybox/patches/0004-timeout-without-fork.patch): repairs `timeout` in a build without `fork`. There, it starts itself again to watch the time, and did not understand its own arguments.
  5. [0005-wget-through-scry.patch](busybox/patches/0005-wget-through-scry.patch): `wget https://…` goes through [Scry](../scry/README.md), Cauldron's way to the web. The browser then makes the encrypted connection, and checks the certificate.
  6. [0006-wget-accept.patch](busybox/patches/0006-wget-accept.patch): sends `Accept: */*`, as Alpine's `wget` does.
  7. [0007-no-question-after-the-prompt.patch](busybox/patches/0007-no-question-after-the-prompt.patch): the shell does not ask the terminal where the cursor is. A command that is pasted, or typed by a button, can be there before the answer, and then the program that it starts, such as Python, gets the answer as keyboard input. If output ends without a line break, this can put a long wrapped command in the wrong place during editing.
- **Comparison tests**
  - Use an [isolated Docker Engine](#build-and-test-the-kernel) because setup can remove an existing Alpine tag. [`npm run test:tools`](test/tools.mjs) compares combined output (`2>&1`) byte for byte and checks exit status for each command in [BusyBox ash](#busybox-ash-shell) in Chrome against Alpine. Known differences are tracked in [differences.mjs](test/compare/differences.mjs) (currently `zcat` on pipes).
  - [`npm run test:linux`](test/linux.mjs) uses prebuilt binaries from `npm run build:all` to compare 4 C test suites (`paths`, `files`, `processes`, `rights`) on Linux and Baba Yaga.

### BusyBox ash shell

`sh.wasm` runs BusyBox's `ash` with [Alpine's shell options](busybox/shell.config). BusyBox's `hush` can use `vfork` alone, but some scripts for Alpine rely on features of `ash`.

- Script compatibility includes `~`, `set -u` and `&>`, which `hush` lacks.
- `vfork` starts ordinary commands in `ash` without copying process memory. Only subshells, `$(...)`, pipelines and `&` need `fork`.
- `fork` in ash uses Binaryen's Asyncify at link time. The [C library](libc/port/src/process/wasm32/wosix_fork.c) saves the stack and restores it in both processes. A signal handler calling `fork` gets `EAGAIN`. The call reference covers [`fork`](wosix/reference.md#fork) and [`vfork`](wosix/reference.md#vfork).

Building `ash` separately keeps the cost of Asyncify out of the other tools. In the shell build, Asyncify slowed down functions and increased program size by 45%.

### Known differences from Alpine BusyBox

1. `zcat` reading from a pipe differs from Alpine in `gzip -c words | zcat | cmp - words`. With `CONFIG_NOMMU=y` (no `fork`), `zcat` inspects the stream header and then spawns `gunzip` as a child process. A pipe cannot be rewound. `zcat` on a file path works, and `gzip -c words | gunzip` works on pipes.
2. [busybox/tools.config](busybox/tools.config) enables applets that work without `fork` and with the available wosix calls. The applets omitted from Alpine's BusyBox fall into these groups:
   - The [ash shell](#busybox-ash-shell) builds separately.
   - Background programs include `crond`, `syslogd`, `klogd`, `ntpd`, `udhcpc`, `init`, `watchdog`, etc.
   - Programs that require Linux headers or system calls include `ip`, `ifconfig`, `route`, `arp`, `traceroute`, `mount`, `umount`, `chroot`, `nsenter`, `unshare`, `inotifyd`, `flock`, `fallocate`, `ionice`, `dmesg`, `iostat`, `mpstat`, `vmstat`, etc.
   - Programs for hardware, block devices, virtual consoles and other users include `fdisk`, `fsck`, `mkfs.vfat`, `losetup`, `modprobe`, `reboot`, `poweroff`, `halt`, `login`, `su`, `passwd`, `adduser`, `deluser`, `setpriv`, `chvt`, `fbset`, etc.
   - Programs that need external network access include `whois`, `sendmail`, `rdate`, `ether-wake`, etc.
3. System identity and stubbed calls come from the musl port.
   - `uname` reports `sysname="wosix"`, `machine="wasm32"`, `release="1"` and `version="1"`. It reads `nodename` from `/etc/hostname`, so `uname -n` and `hostname` match Alpine when that file is set. `uname -s` and `uname -m` report `wosix` and `wasm32`.
   - `sched_getaffinity` reports 1 CPU. `nproc` returns 1 and `test/compare/alpine.mjs` pins Alpine to `--cpuset-cpus 0`.
   - `mprotect`/`madvise`/`mlock`/`munlock`/`sched_yield`/`sync`/`fadvise64_64`/`setpriority` are no-ops. Writable `MAP_SHARED` returns `ENODEV`.
   - [`getrlimit`](libc/port/src/misc/wasm32/wosix_system.c) reports fixed limits including `RLIMIT_NOFILE=256`, `RLIMIT_NPROC=120` and `RLIMIT_STACK=1 MiB`. The [kernel's default soft limit](babayaga/src/settings.rs) is 1024 open files.

## Direct system call performance

These measurements compare early builds with 12 and 56 calls. Moving file access behind the `FileSystem` trait left direct call times about the same. The benchmark also compared direct calls with calls sent to a central kernel thread.

| Time per call | Direct | Central, spinning | Central, sleeping | Central, event loop |
|---|---|---|---|---|
| `getpid` | 3.9 ns | 213 ns | 2.7 µs | 30.0 µs |
| `close(-1)`, the shortest way in and out | 13.0 ns | | | |
| Write 1 byte to `/dev/null` | 21.3 ns | 261 ns | 3.7 µs | 32.4 µs |
| Write 1 byte to a pipe | 36.1 ns | 235 ns | 2.8 µs | 31.0 µs |
| Send 1 byte to another process and get it back | 0.67 µs | 1.2 µs | 16.5 µs | 75.1 µs |

| Programs writing to a pipe of their own | Direct | Central, spinning | Central, sleeping | Central, event loop |
|---|---|---|---|---|
| 1 | 26.3 million calls/s | 4.5 | 0.44 | 0.03 |
| 2 | 51.0 | 4.4 | 0.68 | 0.05 |
| 4 | 95.2 | 3.6 | 0.13 | 0.10 |
| 8 | 217.4 | 2.0 | 0.14 | 0.11 |

- A program that makes a million small calls spends ~0.04 seconds on them. With a central thread that is ~2.8 seconds, or ~31 seconds if that thread also has to handle browser events.
- Direct calls scaled across the tested cores. A central thread used one core for all programs.

These are medians from 33 rounds of `npm run bench` across 3 fresh containers in Chrome 159.0.8154.113 on Windows 11 (peak RAM 972 MB). For comparison, real Linux in Docker on the same PC needs 206 ns for `getpid` and 402 ns for the pipe write (`npm run bench:linux`).

The same measurements included worker startup, throughput and binary sizes.

| | |
|---|---|
| Start a program and wait for it | ~30 to 120 µs, with a worker ready |
| Data through a pipe | About 6 GB/s, in blocks of 64 KB |
| Ctrl-C on an endless loop | The process ends in ~5 ms |

## Kernel implementation

A program can enter the kernel to read a file on its own worker. This avoids sending every system call to a central thread. The runtime sets up the [kernel instances and imports](../docs/machine.md#kernel-instances-and-imports) so each worker can reach the shared kernel state.

### System call dispatch

A file read enters the kernel on the calling worker. Both interfaces reach the same open file table.

1. For Linux, [`linux_1.call`](babayaga/src/linux/mod.rs) takes a call number and six arguments. [files/mod.rs](babayaga/src/linux/files/mod.rs) dispatches number 63 to [`transfer::read`](babayaga/src/linux/files/transfer.rs). For wosix, the generated [`wosix_1.read`](babayaga/src/entry.rs) calls [`calls::read`](babayaga/src/calls.rs).
2. Both entry points call [`thread::enter`](babayaga/src/thread.rs) before the handler runs. It checks that the thread may enter the kernel and has [enough stack space](#stack-space-checks).
3. The handler looks up the descriptor in the calling process, reads into `Output::to_program` and returns the byte count or a negative error number. Locks protect shared state while other threads run kernel code.
4. The emulator handles pending Linux signals at a check-in. For wosix, the kernel can deliver a [signal](wosix/reference.md#sigaction) before returning and repeat an interrupted read when `SA_RESTART` applies. The [program worker](../machine/src/program-worker.ts) calls the program's `wosix_signal` export or falls back to `cauldron.run_handler`. If `siglongjmp` leaves the handler through a Wasm exception, the worker restores the kernel stack pointer.

The kernel instance on a program worker has access to three Wasm memories. One holds kernel state, one belongs to the calling process and one is shared within the container. The build merges [program-memory.wat](babayaga/src/program-memory.wat) into the kernel to check addresses and copy data across memories. See the [process memory layout](../docs/machine.md#process-memory-layout) and [memory isolation limits](../docs/machine.md#memory-isolation-limits).

### Thread waits and wakeups

A thread reading from an empty pipe registers on the pipe's waiting list, releases the lock and waits on its own wakeup counter. A write wakes all the readers on the list. Each checks the pipe again. Signals use the same wakeup mechanism regardless of what the thread is waiting for.

The thread checks for a wakeup briefly before sleeping. Early measurements with a one to two microsecond check showed about a fourfold speedup for programs exchanging data. The current [wait loop](babayaga/src/thread.rs) adapts the number of checks. During some long waits in emulated programs, [thread parking](babayaga/src/parking.rs) releases the worker until the thread wakes up.

### Stopping a program

Emulated programs check a flag while running. A native Wasm program stuck in a loop may never call the kernel, so ending it can require stopping the worker. A worker stopped inside a kernel call would leave locks held and lists partly updated.

[Thread state](babayaga/src/thread.rs) changes atomically on entry and exit. Outside the kernel, another thread can mark the worker's thread as condemned, preventing it from entering again. Inside the kernel, the thread handles the pending signal at a safe point. [Process termination](babayaga/src/process/end.rs) coordinates cleanup.

A test kills thousands of programs at random moments, then checks that no lock is held, no pipe is left open and no memory is lost.

### Stack space checks

The program and the kernel share a native stack. The [native stack check](babayaga/src/program-memory.wat) at kernel entry requires 16 KB of free space, so a deeply recursive program cannot exhaust the stack in the middle of a kernel call. The check took ~4 ns in an early measurement. It relies on Chrome checking that a large stack frame fits before entering a function. A test covers that behavior.

The kernel also keeps a [64 KiB stack per thread](babayaga/src/thread.rs) for Rust code. A call needs 48 KiB free at entry. The rest allows for nested signal handlers.

### Starting a program

[`spawn`](babayaga/src/process/start.rs) prepares the process in shared memory and asks the kernel thread for a worker. The runtime handles [worker assignment](../docs/machine.md#worker-assignment). The [pool](../machine/src/pool.ts) keeps spare workers and can reuse cleared process memory within a container.

### Saving kernel state

Once all threads are at rest, the runtime can copy kernel memory. A partially completed write keeps its progress in the thread record, so the same call can continue after loading. The runtime also saves the memory of emulated programs, including their CPU state.

Native Wasm programs have a call stack that the browser keeps private. A program that makes no calls can prevent a pause. On restore, [`attention::restart`](babayaga/src/attention.rs) ends the native Wasm programs in the saved state. See [saving and restoring state](../docs/saving.md) for the limits.

## Chrome worker and memory limits

The [worker pool](../machine/src/pool.ts) defaults to 112 WebAssembly memory slots for processes and running containers together. A container needs two free slots to start, one for its shared memory and one for its first process. Chrome can refuse an allocation sooner if it still holds memory from a process that has ended. See [WebAssembly memory limits](../docs/machine.md#webassembly-memory-limits) for the allocation rules and startup errors.

## Kernel development rules

The kernel runs on several workers at once. These rules protect shared state and keep blocking calls safe to interrupt when the runtime pauses a container.

1. Do not touch the kernel's memory before `enter` has returned. The [test runner](test/run.mjs) checks the compiled `build/babayaga.wat` for this during `npm test`. The exception is `wosix_1.getpid`, which reads only the current thread's process number.
2. Do not sleep while holding a lock. `thread::wait` releases it first.
3. A waiting call can be interrupted and restarted. Keep the state needed to resume in the thread record. The kernel clears both fields when the call ends.
   - For a timeout, get the end of the wait from `Thread::deadline_after`. Reading the clock again would extend the wait.
   - For a partial write, keep the count in `Thread::progress`. `Special::write` may return `EINTR` after taking some bytes. Any other error means it took none.
4. Structures in shared memory are `repr(C)`.
5. To add a wosix call, describe it in `wosix/wosix.toml` and write it in `babayaga/src/calls.rs`. The rest is generated, and does not compile if the two do not match. Linux calls go into the files of `babayaga/src/linux/`.
6. Several threads of a process can be in the kernel at once. What belongs to a process needs a lock.
7. Everything that looks for other processes or names starts from `thread.process().container()`. What a module keeps for each container is a field of `Container`, see `container.rs`.
8. To wake JavaScript, put `thread::HOST` into a set of waiting threads. Waking it rings the doorbell.

The build pins the Rust toolchain because shared Wasm memory support is experimental. Rust warns about this during compilation.

### Kernel debugging and diagnostics

- `NAMES=1 ./build-kernel.sh` keeps the names of the kernel's functions. A panic comes with a stack trace, and so does a program that breaks, if you pass `onBroken` to `Container.start`.
- Both JavaScript hosts offer `host.print`, which arrives at `onLog`. Remove these calls after debugging because other kernel hosts lack this import.

  ```rust
  #[link(wasm_import_module = "host")]
  unsafe extern "C" {
      fn print(text: *const u8, length: usize);
  }
  let text = alloc::format!("{fd} has {count} bytes");
  unsafe { print(text.as_ptr(), text.len()) };
  ```

- `node test/calls.mjs [--arm64] [--show] [NAME[,ARGUMENT...]...]` builds the C programs of `programs/calls/` as wasm and for arm64, runs them on our kernel and on real Linux, and shows where they differ. `--arm64` runs the same file on both, which needs `node ../cpu/build.mjs`. With `--disk`, the files are on a disk as in the product, and not in memory. Programs with a line that begins with `// arm64 only:` always run that way. `signalfd` and `waits` need it because a Wasm program that uses `linux_1.call` directly gets `EINTR` after a handler with `SA_RESTART`, where Linux makes the call again. The emulator does that for its programs, and `wosix_1` for ordinary wasm programs. For random calls, `users,5000,100` takes 100 sequences beginning with number 5000.
- `node test/stress.mjs [--seconds=1] [--threads=8] [--rounds=2] [--seed=N] [NAME...]` lets threads use futexes, pipes, epoll sets and timers in many ways at once, with pauses at random moments. It notices wakeups that get lost. Run it after every change to `waiting.rs`, `watchers.rs`, `futex.rs`, `timers.rs` or `sync.rs`.
- `node test/linux-calls.mjs` compares the kernel with the list in [linux-calls.md](../docs/linux-calls.md). After adding a call, run it with `--update`.
- `node test/net/run.ts` builds the C programs `tests/guest/net-*.c` as wasm, runs them on the kernel in Node, and compares them with real Linux. [linux-calls.c](test/net/linux-calls.c) replaces functions of the C library, such as `connect`, with ones that make Linux's calls. `--trace` shows each call, and the first lines of `run.ts` list the other options. A stack trace goes from the test into the kernel.

### Kernel memory allocation

[heap.rs](babayaga/src/heap.rs) has `allocate` and `release`, for up to 4 GB in one block. It is also the global allocator, so the kernel and the crates in it can use `Box`, `Vec` and the rest of `alloc`. Those panic if there is no more memory, which stops the machine. Where a program decides how large something gets, use `try_reserve` or `heap::allocate`.

With the cargo feature `checks`, new blocks are filled with `0xAA` and released ones with `0xDD`. `npm run test:heap` builds the kernel that way and tests the heap with eight threads.

## Kernel source directories

| Path | What it is |
|---|---|
| `wosix/wosix.toml` | The definition of all 75 calls, structures and constants |
| `wosix/wosix.h`, `wosix/rust/`, `wosix/reference.md` | Generated C header, Rust bindings and call reference |
| `babayaga/src/` | The kernel (`file_system.rs`, `memory_files.rs`, `devices.rs`, `calls.rs`, `process/`, etc.). `storage.rs` has the files of images, containers and volumes, and `file_service/` with `followers.rs` is for `docker cp` and the editor |
| `libc/` | The musl 1.2.6 port includes `VERSION`, `build.sh`, `patches/`, `port/`, `wosix-cc`, and `wosix-fork` for programs that use `fork` |
| `rust-std/` | The standard library of Rust for wosix, and the commands that build Rust programs |
| `busybox/` | The BusyBox 1.38.0 build includes `VERSION`, `build.sh`, `programs.sh`, `tools.config`, `shell.config`, `patches/` |
| `web/` | A page with a terminal, and a container for the tests. Both use the [TypeScript runtime](../machine/README.md), which has the kernel thread and the workers |
| `programs/` | `launch.c`, kernel test programs, and Linux comparison suites (`programs/linux/`) |
| `test/` | Kernel tests (`run.mjs`), BusyBox vs Alpine (`tools.mjs`), Linux comparison (`linux.mjs`), benchmark (`bench.mjs`), socket tests in C (`net/`) |
| `toolchain/` | The Docker image (`cauldron-kernel-toolchain:3`) and the build script |
