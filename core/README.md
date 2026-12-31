# wci container engine

[Documentation](../docs/README.md) / [Source guide](../docs/development/components.md)

Cauldron's container engine, [wci](../docs/how-it-works/engine.md) (Wasm Container Interface), keeps track of your images, containers, volumes, networks and Compose projects. The editor and the bundled `docker` command use the same [API](../docs/docker-api.md). Start a container in the editor and it shows up in `docker ps` in the bundled terminal.

When a client starts a container, the engine checks access and decides what to run. The [image store](../images/README.md) supplies the layers containing programs and libraries. The [runtime](../machine/README.md) mounts the files and runs the selected command. Rust traits separate those responsibilities so tests can substitute a controlled clock, storage and processes.

## Following an exec request

The engine is written in Rust (`#![forbid(unsafe_code)]`). A browser or Node.js worker hosts its WebAssembly build. Tests can also run it as native code.

`docker exec` asks wci to run another program in an existing container. In the [`docker exec shop-dev node sum.js` example](../docs/docker-api.md#running-a-command-in-a-container), `node` is the Linux executable from the container image.

1. [`router.rs`](crates/wci-core/src/router.rs) checks the caller's [environment access](../docs/docker-api.md#environment-access-limits) and routes the request. [`exec.rs`](crates/wci-core/src/exec.rs) checks that the container is running, stores the options and returns a command ID.
2. The start request supplies the ID. `launch_exec` combines the command options with the container's environment, user and working directory. [The web adapter](crates/web/src/runtime.rs) calls [`RuntimeHost.exec`](../docs/machine.md#runtime-components) to start the program.
3. The engine forwards the requested output streams. `finish_exec` records the exit code before emitting `exec_die`. [`output.rs`](crates/wci-core/tests/output.rs) tests the streams, launch failures and exit status with stand-ins.

## Run the engine

To test the engine without the editor, you can start it in Node.js and point Docker's CLI at it. In the example below, the CLI asks Cauldron to run `echo hi` in an Alpine container.

Follow the [development setup](../docs/development/README.md) and [runtime build instructions](../machine/README.md#build-and-run-the-cli) for the kernel, emulator and image store. To try the API without building those components, add `--stand-ins` to the daemon command. That mode simulates a small shell.

Start the daemon in `core/`. **Choose an unused socket path.** The daemon removes any existing file at that path before listening. If you change the path, use it in both terminals.

```sh
npm ci
npm run build
node web/daemon.ts --socket /tmp/cauldron.sock
```

When the daemon prints its address, open a second terminal. With `DOCKER_CONTEXT` unset, use `DOCKER_HOST` to send this one command to Cauldron.

```sh
DOCKER_HOST=unix:///tmp/cauldron.sock docker run --rm alpine echo hi
```

You should see `hi`. Stop the daemon with Ctrl+C when you're finished.

### Connect from TypeScript

A page or Node.js program can open the engine directly. In this example, `Cauldron.open` uses the folder `my-containers` for storage and the client sends requests over a message port. Only one engine at a time can open the same folder.

The snippet assumes you have imported `DockerClient`, `MessageConnection` and `messagePortChannel` from the [TypeScript client](../extension/api-client/src/index.ts).

```ts
import { Cauldron } from './web/cauldron.ts';

const cauldron = Cauldron.open({ folder: 'my-containers', parts: 'machine' });
const { port } = await cauldron.connect();
const docker = new DockerClient(new MessageConnection(messagePortChannel(port)));
```

## Rust crates and web entry points

| Path | Responsibility |
|---|---|
| `crates/api` | Rust request and response types for Docker and Cauldron, shared with the `cauldron` command |
| `crates/wci-core` | HTTP, request routing, container lifecycle, logs, `attach`, `exec`, events, restart policies, health checks, networks, volumes and images |
| `crates/compose` | Compose environment validation (`load`), types (`project`), output for `docker compose config` (`config`), execution on a Docker engine (`run`) and routes under `/cauldron/v1/projects` (`api`). `examples/compose` runs the same code against local Docker. |
| `crates/environments` | Development environment creation, label lookup and routes under `/cauldron/v1/environments`. It uses the operations and images from `compose`. |
| `crates/logins` | Rules for login and secret access, prompts and Git helper interactions. `wci-core/src/logins` handles I/O. |
| `crates/dockerfile` | Dockerfile parsing (`Dockerfile`), build planning (`Planner`) and BuildKit diagnostics. `wci-core/src/build` executes the plan. |
| `crates/web` | WebAssembly engine for browsers and Node. JavaScript objects from `machine/src/types.ts` implement its host traits. |
| `crates/js` | Calls, byte streams and time shared by `web` and `stand-ins-web` |
| `crates/stand-ins`, `crates/stand-ins-web` | Simulated runtime, image store, storage and a clock that tests advance explicitly |
| `crates/server` | Native engine with stand-ins for tests |
| `web/cauldron.ts` | Engine startup, client connections and notifications to the page |
| `web/worker.ts` | Engine worker with the runtime and image store from `web/machine.ts` |
| `web/daemon.ts` | Docker host in Node, listening on a Unix socket or TCP port |
| `web/platform*.ts` | Browser and Node platform adapters |

Clients get a `MessagePort` for [Docker API messages](../docs/docker-api.md#messages). Each side holds a Web Lock so [`presence.ts`](web/presence.ts) can detect when a page or worker disappears. A client can disconnect while the [engine](../docs/how-it-works/workspace.md#web-tabs) keeps running.

## Host traits

[Host traits](crates/wci-core/src/host) define what an engine needs from its environment. [`crates/web`](crates/web/src/lib.rs) connects the production implementations to the Rust engine.

| Trait | What it does | Who implements it |
|---|---|---|
| `Runtime`, `Process` | Runs containers, and reads and changes their files | `machine/src/machine.ts` |
| `ImageStore` | Pulls, pushes and keeps images | `machine/src/images.ts` |
| `Storage`, `Store` | Keeps the engine's own files | `web/storage-browser.ts` in the browser's private file system, `web/storage-node.ts` |
| `Clock` | The time, and waiting | `crates/js` |
| `Vault` | Encrypts [user logins](../docs/logins.md) | `web/vault.ts`, with a key that the browser does not give out |
| `Host` | Puts them together | `crates/web` |

If the host omits an optional method, requests that require it return status 501 with the method name.

`Engine::extend(name, part)` adds a part that answers everything below `/cauldron/v1/NAME`. Compose uses this. `Engine::call` sends a request without HTTP.

## Request handling and persistent state

- **One thread.** Futures are not `Send`. State is in `RefCell`s, and no borrow is held across an `.await`.
- **Changes.** Update state, write the journal, then notify waiting requests and emit events. A client receiving an event can read the changed state in lists and details. `Engine::complete` finishes the operation even if the client disconnects.
- **Storage.** The [journal](crates/wci-core/src/journal.rs) alternates between two files and checksums each line. It records container, network and volume definitions. Each container has a separate log.
- **Startup.** On a fresh start, [`State::restore`](crates/wci-core/src/container.rs) records exit code 255 for previously running or paused containers and evaluates [restart policies](../docs/docker-api.md#restarts-after-a-reload). Resuming a [checkpoint](crates/wci-core/src/suspend.rs) restores running state on a separate path. See [restart tests](crates/wci-core/tests/restarts.rs) and [checkpoint tests](crates/wci-core/tests/suspend.rs).
- **Options.** [`options.rs`](crates/wci-core/src/options.rs) classifies options as supported, refused with a reason, or accepted with a warning. Unknown options are refused. For a new typed field in `crates/api`, add a matching entry to `options.rs` and remove its placeholder from `HOST_CONFIG` in [`describe.rs`](crates/wci-core/src/describe.rs).

## Build and test

Run these commands in `core/` after sourcing `tools/env.sh` at the repository root. Run `npm ci` once. The test scripts use `../tools/limit.ts` for time and memory limits.

| Command | What it does |
|---|---|
| `npm run build` | Builds the native test server and the engine for browsers and Node into `dist/`. `-- web --quick` builds only the second one, faster but larger |
| `npm test` | Runs `check`, `unit`, `client` and `chrome` |
| `npm run check` | TypeScript, `clippy` for this PC and for WebAssembly, and whether `test/client` is the same as `extension/api-client/test` |
| `npm run unit` | All tests in Rust |
| `npm run client` | The tests of our TypeScript client and of the entry point, in Node, with stand-ins |
| `npm run chrome` | The same in headless Chrome, and pages that come and go |
| `npm run machine` | Containers with the real machine and real images, in Node. `-- --chrome` runs them in Chrome, bundled as in the product |
| `npm run cli` | What the official `docker` command prints, with the real machine. The commands and their output are in `test/cli/*.txt`. `-- --docker` compares them with the real Docker, and `-- --write` writes the files again |
| `npm run compare` | The same requests to the real Docker and to the native server. Fails on differences without an explanation in `test/compare/differences.ts` |
| `npm run copy-client-tests` | Copies the client's tests from `extension/api-client/test` again |
| `npm run clean` | Removes `dist/` and `.work/`, and with `-- --all` also `target/` |

`npm run machine` and `npm run cli` need `kernel/build/babayaga.wasm`, `cpu/dist/emulator.wasm` and `images/dist/images.wasm`. Images come through the mirror in `$CAULDRON_MIRROR`, or from Docker Hub.

The tests of `crates/dockerfile` also run the test files of BuildKit's own parser (Apache 2.0). The repository omits those files and the tests skip them when absent. To include them, run these commands from the repository root.

```sh
. tools/env.sh
folder="$CAULDRON_MAIN/.cache/build/buildkit/src" && mkdir -p "$folder"
curl -fsSL https://github.com/moby/buildkit/archive/refs/tags/v0.27.1.tar.gz | tar -xz --strip-components=1 -C "$folder"
```

## Docker Engine API compatibility

[`npm run compare`](test/compare/run.ts) compares Docker Engine responses with the native test server. [Recorded differences](test/compare/differences.ts) include the following cases.

1. **Test setup and host operating system.** `cauldron.dev=true` (added by `dev-proxy`), `desktop.docker.io/ports.*` (Docker Desktop), `com.docker.volume.anonymous`, default bridge IPv4/IPv6 driver options, `overlay2`/`runc` vs `wci`/`babayaga`, `/var/lib/docker/*` and `/var/run/docker/netns/*` host paths (empty in browser), `MaskedPaths`/`ReadonlyPaths` (`null` in browser), and containerd/runc error prefixes on failed program launch.
2. **Timing and field values.**
   - Events and `wait` only fire after list/inspect state is already updated (Docker's `/wait` can return before `/containers/json` reflects `exited`, and Docker emits `stop` and `die` from separate goroutines so `stop` can arrive before `die`).
   - Validation happens before creation, so a rejected `POST /containers/create` never emits a phantom `destroy` event (Docker emits `destroy` on rollback).
   - `Ports` is always `[]` (never `null`) and `HostConfig.OomKillDisable` is always `false` (Docker switches it from `false` to `null` after start).
   - `NetworkID` is populated immediately on `create`, and `DNSNames` is cleared to `null` when a container stops.
3. **Health status on stop.** Docker sets `State.Health.Status` to `"unhealthy"` when a container stops. wci keeps the last observed health status because stopping is not a failed check.
