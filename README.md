<p align="center">
  <img src="editor/web/icon.svg" alt="Cauldron logo" width="128" height="128" />
</p>

<h1 id="cauldron" align="center">Cauldron</h1>

Cauldron runs unmodified Linux containers directly in Chromium-based browsers (Chrome, Edge, Brave): `arm64` and `x86-64` Docker images, Compose stacks, databases and full development environments. There is no Docker daemon to install, no virtual machine to manage and no remote server running your code.

Standard images such as PostgreSQL, Redis, nginx, Gitea, Node.js, Python, Go and Java run locally in browser workers alongside a built-in VS Code editor. Each application gets an isolated environment with its own files, terminals, debugger, language servers, Open VSX extensions and an Agent panel for coding agents such as Claude Code and Codex.

Cauldron implements a Docker-compatible container engine ([wci](docs/how-it-works/engine.md)), a Linux compatibility layer ([Baba Yaga](docs/how-it-works/kernel.md)), a virtual network ([Gossamer](docs/how-it-works/network.md#gossamer)) and a [CPU emulator](docs/how-it-works/programs.md) that JIT-compiles hot `arm64` code to WebAssembly.

Try it on the [hosted site](https://lennykean.github.io/cauldron/) or install the [browser extension](docs/installation/extension.md).

![Cauldron running the shop Node.js environment with Explorer, sum.js in VS Code and a Linux shell inside shop-dev.](docs/screenshots/shop.png)

## What's inside

- **Unmodified Linux images and Compose.** Run standard `arm64` and `x86-64` images, multi-service `compose.yaml` stacks and `Dockerfile` builds against a [Docker-compatible Engine API](docs/docker-api.md) and bundled `docker` and `cauldron` CLI.
- **VS Code editor and debugging.** Edit container and volume files with built-in TypeScript, Python and Go language servers, `F5` breakpoints for JavaScript, TypeScript and Python (including attaching to running services), Git Source Control and [Open VSX extensions](docs/using/editor.md#installing-vs-code-extensions).
- **Coding agents.** Run [Claude Code, Codex, OpenCode, Antigravity or custom commands](docs/automation/agents.md) inside the container with change review, inline editor marks, Cauldron MCP and per-environment Docker access controls.
- **Private networking and Preview.** Services reach each other by name over [Gossamer](docs/how-it-works/network.md#gossamer) with a Live Network traffic view. Open container web apps in built-in [Preview](docs/using/networking.md#open-preview), or connect [cauldron-bridge](docs/installation/bridge.md) for direct outbound connections (such as SSH) and `localhost` access from desktop apps.
- **Checkpoints and backups.** [Suspend and Resume](docs/using/saving.md#suspending-and-resuming) freezes live running processes and saves a checkpoint to browser storage. [Backup and restore](docs/using/saving.md#downloading-a-backup) exports environments, files and settings as a portable archive.
- **Environment isolation and managed logins.** Each environment has its own network view, Docker socket scope and [credential approvals](docs/logins.md). Optional password or passkey protection encrypts saved logins, variables and personal files at rest.

## Quick start

Cauldron's bundled terminal runs inside its own container and can manage every container in the engine.

Open [Cauldron](https://lennykean.github.io/cauldron/) and select **Open Terminal** under **Get started** in the **Containers** tab (or switch to the [bundled terminal](docs/quick-start.md#open-a-terminal) if a workspace is already open). At the `#` prompt, inspect the engine and start a second container from the built-in image:

```sh
docker version
docker ps
docker run --rm cauldron/terminal echo ready
```

Both `Client` and `Server` name Cauldron, `docker ps` lists the running `cauldron/terminal` container, and the second container prints `ready` and exits.

From the same terminal, try the [two-container networking example](docs/using/networking.md#send-a-request-between-two-containers) to send an HTTP request between containers by name, or [edit a file in VS Code](docs/quick-start.md#save-and-reopen-a-file) and read it back from the shell. To start coding immediately with no image downloads, choose **Create Environment** > [Linux (built in)](docs/using/environments.md#start-with-built-in-linux) for a workspace with a shell, Git and Vim.

## Choose how to run Cauldron

The [hosted site](https://lennykean.github.io/cauldron/) needs no installation. The [browser extension](docs/installation/extension.md) pulls images directly from Docker Hub and keeps containers running in the background while the browser stays open. A [full local build](#build-from-source) adds a local server for Docker Hub, Git and Preview without needing a separate bridge.

| What you want to do | [Hosted site](https://lennykean.github.io/cauldron/) | [Browser extension](docs/installation/extension.md) | [Full local build](docs/installation/README.md#from-a-source-checkout) |
| --- | --- | --- | --- |
| Run the bundled image and built-in Linux | Yes | Yes | Yes |
| Pull images from Docker Hub | Needs the [bridge](docs/installation/bridge.md) | Yes | Yes |
| Open a web app in Preview | Needs the [bridge](docs/installation/bridge.md) | Needs the [bridge](docs/installation/bridge.md) | Yes |
| Clone a Git repository or browse Examples | No | Yes | Yes |
| Keep containers running after closing all editor tabs | No | Yes, while the browser stays open | No |

### Install the browser extension

1. Download the [extension ZIP](https://lennykean.github.io/cauldron/cauldron-extension.zip) and extract it to a folder you'll keep.
2. In a browser based on Chromium 137 or later, open the extensions page, turn on **Developer mode** and select **Load unpacked**.
3. Choose the folder containing `manifest.json`.
4. Open **Cauldron** from the extensions menu and select **Open Editor**.

## Run a Git server and a database

The [Gitea with PostgreSQL walkthrough](docs/using/compose.md#run-gitea-with-postgresql) runs two real services together in one environment. You'll set up Gitea in Preview, create a Git repository, restart both containers and query the repository row directly from PostgreSQL.

![Gitea and PostgreSQL running in the gitea-postgres environment, with Gitea open in Preview on localhost:3000 and connected to PostgreSQL at db:5432.](docs/screenshots/preview.png)

Gitea serves its web interface on port `3000` and connects to PostgreSQL over the environment's private network at `db:5432`. Only Gitea publishes an outside port. This walkthrough uses Docker Hub and Preview; see [installation requirements](docs/installation/README.md#choose-an-installation).

You can also run a single web server such as [nginx](docs/using/containers.md#pull-and-run-an-image) or open [your own code](docs/using/environments.md#opening-existing-code) in a development container.

## Networking

Containers talk to each other by name on Cauldron's [private network](docs/using/networking.md) with no extra setup, and tools such as npm, pip and Go can fetch packages through [Scry](docs/how-it-works/network.md#scry), Cauldron's browser web proxy.

For direct outbound connections (such as SSH or an app's own HTTPS traffic) or to reach published ports from desktop apps on `localhost`, connect [cauldron-bridge](docs/installation/bridge.md) on your computer. For example, publishing `8080:80` opens `localhost:8080` when available and forwards requests to port `80` in the container.

## Where your work lives

Cauldron stores environments in the browser profile and site where you created them, and the browser extension keeps separate storage. Use [Suspend](docs/using/saving.md#suspending-and-resuming) to checkpoint running programs locally, or export a [backup](docs/using/saving.md#moving-work-between-installations) to move environments between installations.

## Container runtime

- **[wci](docs/how-it-works/engine.md)** manages images, volumes, networks, Compose stacks and containers over a [subset of the Docker Engine API](docs/docker-api.md) used by both the editor and the [command line](docs/automation/cli.md).
- **[CPU emulator](docs/how-it-works/programs.md)** executes `arm64` and `x86-64` Linux binaries directly from unmodified images. Hot `arm64` code is JIT-compiled to WebAssembly and cached across runs; `x86-64` currently runs in the interpreter.
- **[Baba Yaga](docs/how-it-works/kernel.md)** is Cauldron's Linux compatibility layer, translating Linux system calls for files, processes, terminals and [Gossamer](docs/how-it-works/network.md#gossamer) sockets onto the browser runtime across all containers in an engine.

Cauldron does not support `--privileged` containers, host devices or GPUs, and browser workers enforce per-process address space and memory slot limits. See [What works and current limits](docs/compatibility.md), the [Linux compatibility table](docs/linux-calls.md) and [runtime architecture](docs/machine.md) for details.

## Abusing WebAssembly

WebAssembly in browsers was designed for isolated compute modules, not multi-process Linux containers. Running real databases, compilers and editors inside a browser meant leaning on a few tricks:

- **JIT-compiling `arm64` to Wasm and caching V8's machine code.** Hot `arm64` loops are translated into new Wasm modules at runtime. To get Chrome to cache V8's compiled native code across visits, a [dedicated Service Worker](docs/machine.md#reusing-compiled-machine-code-in-the-browser) serves cached translation packs back to a background worker over local URLs so V8 saves them to disk.
- **Triggering GC by asking Chrome for 31 GB of RAM.** Browsers don't account for the size of released shared `WebAssembly.Memory` objects and can refuse to collect them until Chrome runs out of memory slots. [Memory cleanup](docs/machine.md#reusing-memory-after-a-program-exits) deliberately allocates and drops a 3 GB `ArrayBuffer` (or asks for 31 GB when space is tight) to nudge V8 into collecting dead memories without actually committing RAM.
- **Shrinking unshrinkable memories by putting processes to sleep.** WebAssembly memories can grow but never shrink. When a server like nginx or PostgreSQL goes quiet, Cauldron [parks its threads, snapshots its dirty pages](docs/machine.md#what-happens-to-an-idle-program), drops the `WebAssembly.Memory` and transparently recreates it when a socket or timer wakes the process. Active servers that free large amounts of memory (such as Vite after startup) are briefly paused and moved to a fresh memory.
- **Faking a 47-bit Linux address space in 32-bit Wasm.** Runtimes like Java, MongoDB, Node.js and Claude Code expect multi-gigabyte or high-aligned 64-bit reservations that don't fit in a 3 GiB Wasm memory. Cauldron links four copies of the emulator at different base addresses, steers large reservations into low memory where it can, and falls back to a [software translation table](docs/machine.md#far-addresses) that maps high 64-bit addresses into gaps below 4 GiB.
- **Running the compatibility layer inside every worker.** Forwarding system calls to a central worker takes tens of microseconds through the browser event loop. Instead, every program worker runs its own `babayaga.wasm` instance against one shared `WebAssembly.Memory`, cutting [simple system calls](kernel/README.md#direct-system-call-performance) down to nanoseconds.
- **Suspending live processes in browser storage.** Because emulated programs keep their registers and call stacks inside linear Wasm memory rather than on the browser's opaque stack, [Suspend](docs/saving.md#suspend-and-resume) can freeze every thread, snapshot process and shared runtime memory alongside the disk, and resume live Linux processes across reloads.

## Build from source

To build Cauldron from a checkout on macOS or Linux, install the [build tools and Docker](docs/development/README.md#build-requirements) (including Node.js 25 or later) and run this from the repository root:

```sh
tools/try.sh
```

The script builds Cauldron, starts the development server and opens the editor. For later sessions, start the [local server](docs/installation/README.md#from-a-source-checkout) without rebuilding.

## Documentation

[All guides](docs/README.md) · [Troubleshooting](docs/troubleshooting.md) · [Automation](docs/automation/README.md) · [Technical reference](docs/reference/README.md) · [Development and testing](docs/development/README.md)
