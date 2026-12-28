# Container runtime implementation

[Documentation](../docs/README.md) / [Source guide](../docs/development/components.md)

The TypeScript runtime connects the [wci engine](../docs/how-it-works/engine.md) to the [Baba Yaga kernel](../docs/how-it-works/kernel.md). Chrome and Node.js can both host this runtime. It assigns workers and memory to [programs](../docs/how-it-works/programs.md) and carries input, output and exit status between them and the engine. The CPU emulator runs supported Linux binaries from the container image on these workers.

## Starting a process

To start a container, the engine calls `start` on a `Machine` instance with the container configuration. To run another program in that container, it passes the container ID and the program to [`Machine.exec`](src/machine.ts). Both calls return a `ProcessHandle` that lets the engine stream output and wait for the result.

1. [`containers.ts`](src/containers.ts) sets up the mounts and network for `start` or finds the running container for `exec`. Both paths resolve the user and pass the program to the kernel through `host.start`.
2. [`kernel-thread.ts`](src/kernel-thread.ts) collects pending starts with `host.next_start`. [The pool](src/pool.ts) assigns a worker and the process's memory.
3. [`program-worker.ts`](src/program-worker.ts) runs the program with the CPU emulator for Linux binaries or directly for Wasm programs. Both use kernel functions on that worker.
4. [`containers.ts`](src/containers.ts) reads the output with `host.read_output`. The engine forwards the requested streams to the client.

For example, [`docker exec shop-dev node sum.js`](../docs/machine.md#runtime-components) runs the image's Linux build of Node.js in `shop-dev`. The terminal receives `The sum is 6` and the container keeps running.

See the [runtime contracts](../docs/machine.md) for the [kernel host calls](../docs/machine.md#kernel-host-interface) and the [engine interfaces](src/types.ts) for the TypeScript API.

## Build and run the CLI

Use the [development toolchain](../docs/development/README.md) and run these examples from `machine/`. This diagnostic CLI calls the runtime directly. It accepts a root file system tar archive or a name listed by `node cli.ts images`. The named examples require local images in `.cache/rootfs` at the repository root. See the [compatibility tests](../tests/README.md#run-tests).

```sh
npm ci                                     # once, in this folder
../kernel/build-kernel.sh && node ../cpu/build.mjs
(cd ../images && npm ci && npm run build -- wasm)   # only for the image store
node cli.ts images                         # the images in .cache/rootfs
node cli.ts run -it alpine                 # a shell
node cli.ts run -i -p 8080:80 alpine nc -l -p 80    # and now open http://localhost:8080
node cli.ts run --strace alpine ls /       # every Linux call, with its arguments
node cli.ts run --stats --repeat 5 python python3 -c 'print(1)'
node cli.ts run --chrome alpine uname -a   # the same in a page of a headless Chrome
node cli.ts run --disk alpine df -h /      # with files on a disk, as in the product, and not in memory
node cli.ts help
```

Node.js runs the TypeScript CLI directly. For example, in `node cli.ts run --strace alpine ls /`, the program inside Alpine is `ls`. After a TypeScript edit, rerun the command. Use `--strace` for Linux calls and `--stats` for execution and translation counts. The default file system lives in memory. `--disk` uses the image store and disk worker.

## Source files

| File | What it does |
|---|---|
| `src/machine.ts`, `src/types.ts` | Message-based API for the engine, CLI and tests |
| `src/kernel-thread.ts` | Kernel notifications, worker startup and runtime services |
| `src/containers.ts` | Container lifecycle, program input, output and exit codes |
| `src/pool.ts`, `src/asleep.ts`, `src/room.ts` | Worker assignment, idle memory release and memory budgets |
| `src/program-worker.ts` | Wasm instances, `fork`, `execve` and traps |
| `src/jit.ts`, `src/code.ts` | The function table of a thread, and the library of translated code of a container |
| `src/translations.ts`, `src/translator.ts` | Translated code that all containers share, and the worker that makes it |
| `src/packs.ts`, `src/packs-node.ts`, `src/packs-browser.ts`, `src/packs-worker.ts` | Persistent translation cache and its worker |
| `src/packs-service.ts`, `src/packs-page.ts` | A service worker, so that browsers keep the machine code of it too |
| `src/kernel.ts`, `src/list.ts` | The kernel's exports for JavaScript, with their types, and what runs right now |
| `src/memory.ts` | Copies and clears ranges of a process's memory |
| `src/moments.ts`, `src/gate.ts` | Snapshot and restore, with changes blocked during the copy |
| `src/checkpoint-format.ts`, `src/checkpoint-store.ts` | Format checks and storage for [Suspend and Resume](../docs/saving.md#suspend-and-resume) |
| `src/files.ts`, `src/tar.ts` | Files in the kernel's memory, from tar archives, and what every container has mounted |
| `src/stored-files.ts` | Files of images, containers and volumes on the disk |
| `src/disk.ts`, `src/disk-worker.ts`, `src/stores*.ts` | Disk requests, the browser's origin private file system (OPFS) and Node directories |
| `src/file-service.ts`, `src/files-worker.ts` | The worker for `docker cp`, `commit` and the editor |
| `src/users.ts` | Finds `--user` in `/etc/passwd` and `/etc/group` |
| `src/network.ts` | [Gossamer](../docs/how-it-works/network.md#gossamer) network membership, published ports and connections to programs |
| `src/gossamer.ts` | The interface of the network inside the machine, for everything on the kernel thread. `gossamer-stub.ts` is one without a kernel, for tests |
| `src/kernel-gossamer.ts`, `src/kernel-end.ts` | The same on top of the kernel, and one connection as a pair of streams |
| `src/connections.ts` | Who is connected to whom, for the live view of the network |
| `src/outside.ts`, `src/way-out*.ts` | External connections through cauldron-bridge (`way-out-bridge.ts`) or native Node sockets (`way-out-node.ts`) |
| `src/dns.ts` | Answers name lookups |
| `src/images.ts` | The image store: pulls images, and keeps their layers where the kernel finds them |
| `src/images/` | Its parts: `registry.ts` talks to registries, `layers.ts` decides what to download and delete, `push.ts` uploads, `catalog.ts` is the list of images, and `worker.ts` unpacks |
| `src/wasm-program.ts` | Prepares Wasm programs, including the bundled tools and kernel tests |
| `src/strace*.ts` | Turns Linux calls into text for `--strace` |
| `src/platform*.ts` | What browsers and Node do differently |
| `cli.ts`, `cli/` | The command line |
| `chrome/` | Runs the machine in a page of a headless Chrome, for `--chrome` and for tests |
| `build.ts` | Makes `dist/` for pages: the scripts of the machine and the image store, their wasm files, and the image of the terminal |

## Worker communication

The kernel thread can receive messages while a program is busy. A program worker inside a long Wasm call cannot. Workers therefore share kernel memory, and the kernel can set a flag for the program to read at its next check-in.

```mermaid
---
title: Assigning a worker to a program thread
---
flowchart TD
    client["Machine"] -->|Request message| coordinator["Kernel thread"]
    coordinator -->|Start message| program["Program worker"]
    coordinator -->|Updates| shared["Shared kernel memory"]
    program -->|System calls| shared
    coordinator -->|Sets flag| flags["Container check-in flags"]
    program -->|Reads flag| flags
```

- **Kernel thread.** Handles [kernel notifications](../docs/machine.md#kernel-doorbell-notifications), new processes and threads, terminal input and output, and external connections. It must stay available while a program waits. Ordinary system calls and connections between containers use the kernel on the calling worker.
- **Program workers.** Each running thread has a worker. Workers also share the thread count and access to translated code. The pool prefers a worker that ran the same program with the same memory so it can reuse Wasm instances and function tables. [Parked threads](../docs/machine.md#worker-and-memory-pools) can release workers.
- **Disk worker.** Owns the open stores for the [container file systems](../docs/machine.md#file-storage-and-write-durability). A thread that needs disk data queues a request in kernel memory and waits for a reply. The disk worker waits only on storage.
- **Files worker.** Handles editor requests, `docker cp`, `commit` and `export` so disk access cannot block the kernel thread. A dedicated port connects `Machine` to this worker for archives.
- **Translation cache.** Used memories and code translated inside a container stay in that container. Stopping a container releases its workers and memories. The runtime can keep its translations for the next start of that container. The [shared translation cache](../docs/machine.md#sharing-translations-across-containers) uses translations made separately from image files. The packs worker stores these without access to program memory.

With disk storage and shared translations enabled, the `packs` option of `Machine.start` selects the cache location. Set it to `false` to disable persistence. Node uses `.cache/packs` or the folder named by `CAULDRON_PACKS`. A page can also call `keepMachineCode` from [`src/packs-page.ts`](src/packs-page.ts), as [`core/web`](../core/web/platform-browser.ts) does.

## Add a component to the kernel thread

Register the component in [`src/kernel-thread.ts`](src/kernel-thread.ts). The interfaces in [`src/containers.ts`](src/containers.ts) separate lifecycle events from file access.

- **`Part`** receives notifications when a container is created, starts, ends or is removed. Its `reasons` declare which kernel notifications it handles. For each public entry in `methods`, add a wrapper to `Machine`, such as `connect(...) { return this.#caller.call('connect', ...) }`.
- **`Files`** supplies a container's file system. With the `storage` option, `StoredFiles` in `src/stored-files.ts` uses the image store's folder and persists changes to containers and volumes. Without it, `MemoryFiles` in `src/files.ts` unpacks a tar archive in kernel memory. Those files disappear when the runtime ends.

Keep the kernel thread free to handle notifications. Avoid blocking waits.

A component that tracks containers or programs must implement `save()` and `restore(saved)` to keep its state consistent with a restored snapshot. See [Saving and restoring machine state](../docs/machine.md#saving-and-restoring-machine-state).

## Run the runtime tests

```sh
npm test                   # in Node
npm run test:chromium      # the same cases in Chrome
```

[`test/pool.test.ts`](test/pool.test.ts) covers worker and memory reuse. [`test/checkpoint-store.test.ts`](test/checkpoint-store.test.ts) exercises failed checkpoint transactions with real files and simulated failures, without guest processes.

`test/way-out-bridge.test.ts` and `test/chromium/bridge.ts` test connections through cauldron-bridge. See the [browser client instructions in `bridge/README.md`](../bridge/README.md#browser-client) to build the test prerequisites.

`test/storage.test.ts` tests the files of containers and volumes with a small image and without programs. `test/crash.test.ts` kills a process again and again while it writes (`SEEDS=50` for more rounds). `test/store-history.test.ts` and `test/store-moments.test.ts` go back to earlier moments of the files, the second one together with the kernel's memory. `node test/storage/measure-node.ts` and `measure-chrome.ts` measure, with real images in the folder that they are told.

`test/packages.test.ts` lets several programs install thousands of packages into one volume, while everything is made safe again and again. Then it compares every file. `node test/storage/measure-packages.ts 30000 --chrome` measures what `npm install`, `git status`, `git checkout`, `rm -rf` and copying do with a volume. `node test/chromium/closing.ts 5` does an install five times and closes the tab or kills Chrome in the middle of it. `npm run test:chromium` does that once.

`test/copies.test.ts` copies volumes and containers while somebody writes to them.

`test/stored-containers.test.ts` runs programs in containers whose files are on the disk: more containers than the kernel has room for, and somebody who follows the changes. `test/mounts.test.ts` mounts volumes and images while programs run.

`test/images.test.ts` and `test/image-push.test.ts` test the image store in Node, with registries of their own. `images/test` compares its images with Docker, and tests it in Chrome.

`test/network.test.ts` has what only works in Node: published ports, and this PC as seen from a container.

`test/cases.ts` has the cases for both. Those with an image need the emulator (`node ../cpu/build.mjs`) and `.cache/rootfs`. Without them, they are skipped.

[Snapshot tests](test/moment-cases.ts) save and restore [runtime moments](../docs/saving.md#moments). The randomized script prints its seed. Set `SEED=123` to repeat a run with that seed. To check that a program still prints the expected output after random saves and restores, run `node ../tests/run.ts --rewind 123 WHAT` with a test name in place of `WHAT`. Supported targets are `node` (the default), `disk` and `chromium`.
