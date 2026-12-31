# What works and current limits

[Documentation](README.md) / [Technical reference](reference/README.md)

Cauldron runs unmodified Linux container images inside Chromium-based browsers without a Docker daemon or virtual machine. This page summarizes what is tested against Docker today and where Cauldron's browser runtime differs from Docker on a native Linux host.

## Tested images and workloads

Cauldron's [image command](../tests/README.md#commands-in-docker-images) and [terminal session](../tests/README.md#terminal-sessions) suites compare container output, exit codes and terminal screens against Docker across standard images:

| Category | Tested against Docker |
| --- | --- |
| Base distributions | Alpine (`apk`), Debian (`apt`/`dpkg`), Ubuntu, BusyBox |
| Databases and caches | PostgreSQL, MariaDB, MongoDB, Redis, Memcached, SQLite |
| Web servers | nginx, Apache `httpd`, Caddy, Traefik `whoami` |
| Languages and compilers | Node.js, Python (glibc and musl), Go, Java, .NET, PHP, Ruby, Perl, GCC, TCC, compiled Rust binaries |
| Terminal tools and debuggers | Git, Vim, nano, `tmux`, `screen`, `htop`, `less`, `fzf`, `zsh`, `fish`, `jq`, `curl`, `ssh`, `rsync`, `strace`, `gdb`, `lldb`, Delve |

End-to-end [browser stories](../tests/README.md#browser-stories) also exercise multi-service environments in Chrome, including Gitea with PostgreSQL, React/Vite/Node.js with PostgreSQL, and coding agents. In the editor, Cauldron ships built-in language servers for TypeScript, Python (`ty`) and Go (`gopls`), built-in `F5` debugging for JavaScript, TypeScript and Python, Git Source Control and Open VSX extension support.

## Architecture and performance

- **arm64 vs. x86-64.** Cauldron prefers `linux/arm64` when pulling multi-platform images and falls back to `linux/amd64`. Hot `arm64` code is JIT-compiled to WebAssembly and cached across visits; `x86-64` runs in the interpreter and is noticeably slower for compute-heavy workloads.
- **CPU feature levels.** `arm64` supports ARMv8.0 plus selected extensions (LSE atomics, CRC32, dot products). `x86-64` supports up to `x86-64-v2` (through SSE4.2, `popcnt` and `cmpxchg16b`); AVX, BMI, AES and `rdrand` are undefined. Binaries compiled specifically for newer instructions exit with `SIGILL`. See [CPU emulator](machine.md#cpu-emulator).
- **32-bit binaries.** Not supported (`int 0x80` and 32-bit Linux binaries are unavailable).

## Container and Docker limits

- **No privileged containers or host devices.** `--privileged`, host networking, host PID namespaces, kernel modules, hardware devices and GPUs are unsupported. Cauldron refuses options it cannot honor instead of ignoring them silently. See [Creating a container](docker-api.md#creating-a-container).
- **No Swarm or BuildKit gRPC.** Swarm endpoints and Docker plugins are unsupported. `docker build` runs Cauldron's own BuildKit-compatible builder, omitting remote Git contexts, `RUN --mount=type=ssh`, multi-platform builds and attestations. See [Builds](docker-api.md#builds).
- **System call compatibility.** [Baba Yaga](how-it-works/kernel.md), Cauldron's Linux compatibility layer, implements the system calls ordinary server and developer workloads use, matching Docker's default seccomp refusals for privileged calls. Notable differences include a 3 GiB initial `RLIMIT_AS` per process, process-wide rather than per-thread user IDs, a 32 supplementary group limit and no file capabilities (`setcap`). See the [Linux system call table](linux-calls.md).
- **Memory and process slots.** Each process starts with a 3 GiB private WebAssembly memory limit (`RLIMIT_AS`), expandable behind the shared window, plus a 47-bit software translation table for runtimes (such as Node.js, JavaScriptCore and GraalVM) that make larger virtual reservations. Browser memory-slot limits cap each engine to roughly a hundred concurrent processes, and heavy JIT runtimes such as `.NET` can use several gigabytes of browser memory for translated WebAssembly modules beyond what container stats report. See [WebAssembly memory limits](machine.md#webassembly-memory-limits) and [memory cost of translated code](machine.md#memory-cost-of-translated-code).

## Browser and installation limits

- **Browser support.** Requires a Chromium-based browser (Chrome, Edge or Brave). The browser extension requires Chromium 137 or later.
- **Persistence and tabs.** Environments live in browser storage, isolated by site origin and browser profile (with separate storage for the extension). On the web, closing or reloading the tab running the engine interrupts programs across connected tabs unless you [Suspend](using/saving.md#suspending-and-resuming) first. Quitting the browser stops containers in all installations.
- **Networking.** Container-to-container networking works everywhere over [Gossamer](how-it-works/network.md#gossamer). Direct outbound connections (such as SSH or an app's own HTTPS traffic) and `localhost` access from desktop apps require [cauldron-bridge](installation/bridge.md), which currently handles IPv4 only. Without the bridge, [Scry](networking.md#scry) proxies supported tools like `npm`, `pip` and `go` through browser `fetch`.
- **Static hosted site vs. extension vs. local build.** The hosted site needs the bridge for Docker Hub and Preview and cannot clone Git repositories or load the Examples gallery. The browser extension can pull from Docker Hub and clone repositories directly, but needs the bridge for Preview. See [Choose an installation](installation/README.md#choose-an-installation).
- **VS Code extensions.** Installed desktop extensions run in a browser worker using Cauldron's Node.js layer. Extensions that rely on native `.node` add-ons may have missing features, and extension webviews that dynamically fetch assets or embed container servers need a [full local build](installation/README.md#from-a-source-checkout). See [Editor limitations](../editor/README.md#editor-limitations).

---

[Technical reference](reference/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
