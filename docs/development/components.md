# Cauldron source guide

[Documentation](../README.md) / [Development](README.md)

A request to run a container starts in the editor or terminal. The engine decides what to run, the runtime sets up files and networking, and the CPU emulator executes the Linux program. Cauldron's Linux compatibility layer (Baba Yaga) handles the program's requests to open files or connect to servers.

The [architecture overview](../how-it-works/README.md) follows an nginx container through those steps.

## Editor and terminals

[Editor and terminals](../how-it-works/workspace.md) explains how a window selects the container for its files and shell.

| Feature | Implementation |
|---|---|
| Workbench and browser tabs | [`editor`](../../editor/README.md) builds and patches VS Code for the web. Its [engine connection](../../editor/README.md#engine-ownership-across-tabs) lets tabs share containers. |
| Container views | [`desktop`](../../desktop/README.md) renders the views. [`extension/container-tools`](../../extension/container-tools/README.md) connects the workbench, including its files and terminals, to the engine. |
| Browser extension | [`extension`](../../extension/README.md) packages the side panel, editor and offscreen page that owns the engine. The directory also contains VS Code integrations used on the site. |
| Source Control | [Git integration](../../extension/git/README.md) runs Git in the container. [Login prompts](../../extension/logins/README.md) display the engine's requests for credentials or environment access. |
| Tasks and debugging | [Desktop task extensions](../../extension/from-desktop/README.md) discover tasks. [Python debugging and attachment](../../extension/debugging/README.md) and [js-debug](../../extension/js-debug/README.md) use [debugger helpers](../../debugger/README.md) in containers. |
| Language support | [Python and Go servers](../../extension/languages/README.md) run with the environment's tools. [TypeScript and JavaScript](../../extension/typescript/README.md) use a worker that reads the environment's files. |

## VS Code extension host

The [VS Code extension host](../how-it-works/workspace.md#vs-code-extension-host) runs installed desktop extensions with the [Node.js runtime in `node`](../../node/README.md). [`extension-packs`](../../extension/extension-packs/README.md) reads extension files from VSIX archives. The `node` command in an environment shell runs the [executable in the image](../how-it-works/programs.md).

Bundled integrations also use [`node-api`](../../extension/node-api/README.md) for Node.js modules, [`node-worker`](../../extension/node-worker/README.md) to start programs such as the TypeScript server in workers, and [`sync-files`](../../extension/sync-files/README.md) for synchronous reads and writes to container files.

## Images and containers

[Images and containers](../how-it-works/engine.md) follows a request from the editor or command line through image selection, mounts and startup.

- [`core`](../../core/README.md) implements the container engine, wci (Wasm Container Interface). It handles [Docker API requests](../docker-api.md), Compose projects and builds.
- [`images`](../../images/README.md) stores image layers and implements the file systems for writable layers and volumes.
- [`cli`](../../cli/README.md) implements `cauldron` and Docker-compatible commands. [`cli/terminal`](../../cli/terminal/README.md) packages the bundled shell and client.
- [`cli/tools`](../../cli/tools/README.md) supplies `/opt/cauldron` in dev environments, including the [curl](../../cli/tools/curl/README.md), [Git](../../cli/tools/git/README.md) and [less](../../cli/tools/less/README.md) ports.

## Programs, compatibility layer and files

| Execution step | Implementation and contract |
|---|---|
| [Program startup](../how-it-works/programs.md) | [`machine`](../../machine/README.md) connects the engine to Baba Yaga and assigns workers. See the [runtime interfaces](../machine.md#engine-interfaces). |
| [CPU instructions](../how-it-works/programs.md) | [`cpu`](../../cpu/README.md) interprets arm64 and x86-64 code and translates frequently used arm64 code to WebAssembly. [`x64-check`](../../cpu/crates/x64-check/README.md) checks the x86-64 interpreter. |
| [System calls](../how-it-works/kernel.md) | [`kernel`](../../kernel/README.md) implements Baba Yaga, Cauldron's Linux compatibility layer. Compare [Linux calls](../linux-calls.md) with [wosix](../../kernel/wosix/reference.md) (Wasm Operating System Interface) for WebAssembly programs. [`kernel/rust-std`](../../kernel/rust-std/README.md) supports Rust programs targeting wosix. |
| [Environment files](../how-it-works/files.md) | Baba Yaga resolves [mounts](../file-systems.md#mounts) through the [file system interface](../file-systems.md). The [disk worker](../machine.md#file-storage-and-write-durability) handles browser storage. |

## Networking

[Gossamer](../how-it-works/network.md#gossamer) connects services inside Cauldron. [cauldron-bridge](../../bridge/README.md) lets containers reach outside servers and lets desktop apps connect to published ports. [Scry](../../scry/README.md) handles web requests the browser can make directly. See [routing rules](../networking.md#connection-routing).

- [`server`](../../server/README.md) serves the local build and provides registry and Git proxies. [`preview`](../../preview/README.md) routes web requests from its preview origins to container ports.
- [`scry`](../../scry/README.md) makes web requests for supported tools through the browser. [`bridge`](../../bridge/README.md) implements the optional native bridge for host ports and external connections.

## Examples and templates

- See [Compose examples](../../examples/README.md) for the source and license of the pinned [Gitea with PostgreSQL example](../using/compose.md#run-gitea-with-postgresql). The Examples list in Cauldron uses the current files upstream.
- [Create Environment](../using/environments.md#creating-a-nodejs-environment) starts with an empty folder and the tools for your chosen language. [`templates.rs`](../../core/crates/environments/src/templates.rs) defines the choices in that menu.
- To try a working application, use [Open Folder](../../templates/README.md#open-a-sample) and select a sample from your checkout. Each sample includes its own guide. Choose the [web app](../../templates/web-app/README.md), [Python API](../../templates/python-api/README.md) or [static site](../../templates/static-site/README.md).

## Development and experiments

[Shared tools](../../tools/README.md) build and test the components. [Pages packaging](../../tools/pages/README.md) produces the static site. The [test suites](../../tests/README.md) include [Linux Test Project comparisons](../../tests/ltp/README.md) and [browser stories](../../tests/README.md#browser-stories).

| Experiment | What it checks |
|---|---|
| [Chrome background workers](../../editor/background-test/README.md) | Measure whether a test worker keeps running after the last Chrome window closes on Windows. See [engine lifetime](../how-it-works/workspace.md) for Cauldron. |
| [Blink benchmarks](../../cpu/blink-web/README.md) | Compare an x86-64 interpreter compiled to Wasm with native execution in Docker. Cauldron uses [its own emulator](../how-it-works/programs.md). |
| [Wasm loader](../../loader/README.md) | Test interrupting a Wasm program and saving its stack with a simulated kernel. See [Baba Yaga](../how-it-works/kernel.md) for Cauldron's system calls. |
| [v8s](../../v8s/README.md) | Run a Kubernetes deployment through the [container engine](../how-it-works/engine.md) and check how the node replaces a stopped container. |

---

[Builds and tests](README.md) | [Technical reference](../reference/README.md)
