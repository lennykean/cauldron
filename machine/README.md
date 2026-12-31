# Container runtime implementation

[Documentation](../docs/README.md) / [Source guide](../docs/development/components.md)

The runtime starts programs inside Cauldron containers. When you type `docker exec`, the [container engine](../docs/how-it-works/engine.md) selects the container and asks the runtime to run the command. The runtime provides memory and a browser worker, connects the program to the terminal and reports the exit status.

On that worker, the [CPU emulator](../docs/how-it-works/programs.md) executes the Linux binary from the image. Cauldron's [Linux compatibility layer](../docs/how-it-works/kernel.md), Baba Yaga, handles system calls. To test the same TypeScript runtime outside the browser, use the [diagnostic CLI](#build-and-run-the-cli) with Node.js on your computer.

## Starting a process

To start a container, the engine calls `start` on a `Machine` instance with the container configuration. To run another program in that container, it passes the container ID and the program to [`Machine.exec`](src/machine.ts). Both calls return a `ProcessHandle` that lets the engine stream output and wait for the result.

1. [`containers.ts`](src/containers.ts) sets up the mounts and network for `start` or finds the running container for `exec`. Both paths resolve the user and pass the program to the kernel through `host.start`.
2. [`kernel-thread.ts`](src/kernel-thread.ts) collects pending starts with `host.next_start`. [The pool](src/pool.ts) assigns a worker and the process's memory.
3. [`program-worker.ts`](src/program-worker.ts) runs the program with the CPU emulator for Linux binaries or directly for Wasm programs. Both use kernel functions on that worker.
4. [`containers.ts`](src/containers.ts) reads the output with `host.read_output`. The engine forwards the requested streams to the client.

For example, [`docker exec shop-dev node sum.js`](../docs/machine.md#runtime-components) runs the script from the [editor guide](../docs/using/editor.md#running-a-file) with the Linux build of Node.js in the development container. The terminal displays the sum. Node.js exits and `shop-dev` keeps running.

See the [runtime contracts](../docs/machine.md) for the [kernel host calls](../docs/machine.md#kernel-host-interface) and the [engine interfaces](src/types.ts) for the TypeScript API.

## Build and run the CLI

Use the diagnostic CLI to run a command in a container without starting the editor. Start in `machine/` on your computer with the [build requirements](../docs/development/README.md#build-requirements) installed. These commands build the kernel and emulator, then list the images the CLI can use by name.

```sh
node ../tools/setup.ts
. ../tools/env.sh
npm ci
../kernel/build-kernel.sh
node ../cpu/build.mjs
node cli.ts images
```

An empty list is normal on a fresh checkout. The CLI accepts a root file system tar archive, such as one made by `docker export`. To use a short name like `alpine`, put `alpine.tar` in `.cache/rootfs` at the repository root. A bare archive has no default command, so specify the program to run, such as `sh`. The [compatibility tests](../tests/README.md#run-tests) also populate that folder.

Choose an example for an image you have. Node.js on your computer runs the TypeScript CLI. In the first example, `ls` runs inside Alpine. After a TypeScript edit, rerun the command.

| Command in `machine/` | What to expect |
| --- | --- |
| `node cli.ts run --strace alpine ls /` | List the root directory and trace Linux system calls. |
| `node cli.ts run -it alpine sh` | Open a shell. Type `exit` to return to your computer's terminal. |
| `node cli.ts run -i -p 8080:80 alpine nc -l -p 80` | Listen for a connection. Open `http://localhost:8080` on your computer to see the request in the terminal. |
| `node cli.ts run --stats --repeat 5 python python3 -c 'print(1)'` | Run Python five times and report execution and translation counts. |
| `node cli.ts run --chrome alpine uname -a` | Run the container in a headless Chrome tab. |
| `node cli.ts run --disk alpine df -h /` | Use the disk worker and image store. Build the store first with `(cd ../images && npm ci && npm run build -- wasm)`. |
| `node cli.ts help` | List CLI options. |

## Source layout

Files under `src/` are grouped into these subsystems (most files begin with a summary comment):

| Area | Entry points |
|---|---|
| Engine API & lifecycle | `src/machine.ts`, `src/types.ts`, `src/kernel-thread.ts`, `src/containers.ts` |
| Worker, memory & sleep pools | `src/pool.ts`, `src/asleep.ts`, `src/room.ts`, `src/program-worker.ts`, `src/wasm-program.ts` |
| Translation & pack caches | `src/jit.ts`, `src/code.ts`, `src/translations.ts`, `src/translator.ts`, `src/packs*.ts` |
| Storage, mounts & snapshots | `src/files.ts`, `src/stored-files.ts`, `src/disk*.ts`, `src/file-service.ts`, `src/files-worker.ts`, `src/moments.ts`, `src/checkpoint-*.ts` |
| Networking & DNS | `src/network.ts`, `src/gossamer.ts`, `src/outside.ts`, `src/way-out*.ts`, `src/dns.ts`, `src/connections.ts` |
| Image store | `src/images.ts`, `src/images/` (registry, layers, push, catalog, unpack worker) |
| CLI, Chrome runner & bundling | `cli.ts`, `cli/`, `chrome/`, `build.ts`, `src/platform*.ts`, `src/strace*.ts` |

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

Use the kernel thread for work that must continue while a program is busy, such as forwarding messages.

Register the component in [`src/kernel-thread.ts`](src/kernel-thread.ts). The interfaces in [`src/containers.ts`](src/containers.ts) separate lifecycle events from file access.

- `Part` receives notifications when a container is created, starts, ends or is removed. Its `reasons` declare which kernel notifications it handles. For each public entry in `methods`, add a wrapper to `Machine`, such as `connect(...) { return this.#caller.call('connect', ...) }`.
- `Files` supplies a container's file system. With the `storage` option, `StoredFiles` in `src/stored-files.ts` uses the image store's folder and persists changes to containers and volumes. Without it, `MemoryFiles` in `src/files.ts` unpacks a tar archive in kernel memory. Those files disappear when the runtime ends.

Keep the kernel thread free to handle notifications. Avoid blocking waits.

A component that tracks containers or programs must implement `save()` and `restore(saved)` to keep its state consistent with a restored snapshot. See [Saving and restoring machine state](../docs/machine.md#saving-and-restoring-machine-state).

## Run the runtime tests

Use these tests to check a runtime change in Node.js on your computer and in a Chrome tab. Both run the [shared cases](test/cases.ts). The Node suite also checks storage, networking and worker management. The Chrome suite exercises the bridge in a browser worker and interrupts an install to check recovery.

First complete the [CLI build](#build-and-run-the-cli) through `node cli.ts images`. You can continue with an empty image list. From `machine/`, build the test programs that run inside containers and the image store used by the storage tests.

```sh
../kernel/build-programs.sh
(cd ../images && npm ci && npm run build -- wasm)
```

Cases that use a particular image skip if its tar archive is missing from `.cache/rootfs`. To include the bridge tests, build the [bridge and its browser client](../bridge/README.md#build-and-test-the-client). Otherwise those tests report a skip.

Run either suite in `machine/` and check the skip messages as well as failures.

```sh
npm test                   # TypeScript checks and the Node suite
npm run test:chromium      # Chrome suite
```

### Find the test for a change

| What you're changing | Tests in `machine/test/` |
| --- | --- |
| Worker and memory reuse | [`pool.test.ts`](test/pool.test.ts) |
| Network access | `network.test.ts` checks published ports and access to the host from Node. `way-out-bridge.test.ts` and `chromium/bridge.ts` use the real bridge. |
| Images | `images.test.ts` and `image-push.test.ts` run their own registries. The [image store tests](../images/README.md) also compare results with Docker and run in Chrome. |
| Container and volume files | `storage.test.ts` uses a small image without running programs. `copies.test.ts` checks copies during writes. `mounts.test.ts` changes mounts while programs run. `stored-containers.test.ts` exercises more disk-backed containers than the kernel can hold at once. |
| Interrupted writes | `crash.test.ts` kills a process during writes. Set `SEEDS=50` for more rounds. `packages.test.ts` checks every file after several programs install packages into one volume while the runtime saves changes. |
| Recovery | `checkpoint-store.test.ts` simulates failures during a save. `store-history.test.ts` restores earlier files. `store-moments.test.ts` restores them together with kernel memory. |

The [snapshot tests](test/moment-cases.ts) save and restore [runtime moments](../docs/saving.md#moments). To repeat a randomized run, set `SEED` to the number it printed. To check that a Linux program still prints the expected output across restores, follow the [compatibility test setup](../tests/README.md#run-tests), then run `node tests/run.ts signals --rewind 123` from the repository root. Supported targets are `node` (the default), `disk` and `chromium`.

### Measure storage and repeat interruption tests

Run these commands individually in `machine/`.

| Command | What it checks |
| --- | --- |
| `node test/storage/measure-node.ts` or `node test/storage/measure-chrome.ts` | File operations with Python and Node.js images. The [image loader](test/storage/stores.ts) fetches missing images through the mirror at `127.0.0.1:5001`. |
| `node test/storage/measure-packages.ts 30000 --chrome` | The cost of installing, copying, checking out and removing files in a volume. |
| `node test/chromium/closing.ts 5` | Recovery when the tab closes or Chrome exits during an install. The Chrome suite uses one round. |
