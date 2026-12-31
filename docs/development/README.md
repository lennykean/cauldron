# Developing Cauldron

[Documentation](../README.md)

To test a change to Cauldron, build it from source and open the editor in a Chromium-based browser. The development server loads the editor from your checkout and usually starts [cauldron-bridge](../../server/README.md#cauldron-bridge-connection) so containers can reach outside servers. To use an existing build, see [Installation](../installation/README.md).

Use the [source guide](components.md) to find the code behind an editor action, a container or a system call. [How Cauldron works](../how-it-works/README.md) shows how those parts work together to run nginx.

## Build requirements

Use a Git checkout on macOS or a Linux distribution with glibc. [`tools/setup.ts`](../../tools/setup.ts) provides tools for arm64 and x64. The first build needs internet access and about 6 GB of memory for VS Code. Full Cauldron builds are not supported directly on Windows, though you can build [`cauldron-bridge` on Windows](../installation/bridge.md#build-the-bridge-from-source) with Docker.

The build uses Docker to compile [OpenSSH, SQLite and Vim](../../cli/tools/linux/programs.ts) for the bundled terminal. Once you open the editor, Cauldron runs your containers in the browser.

- Install Node.js 25 or later with npm, the Docker CLI and the WebAssembly Binary Toolkit (WABT).
- The build uses a C compiler, `make`, `patch`, Perl, `shasum`, `curl` and `tar` with gzip, bzip2 and xz support.
- On macOS, install Apple Command Line Tools and Colima. From the repository root, run [`tools/vm.sh`](../../tools/vm.sh) to start the `cauldron` VM and its registry mirror. The script requests 8 CPUs, 10 GiB of memory and a 60 GiB disk.
- On Linux, use GCC with Linux headers and install `unzip`. For the build, create a Docker context named `cauldron` that points to a local Docker Engine. The [compatibility tests](../../tests/README.md#run-tests) use a separate Docker context.

### Configure Docker on Linux

Run `docker context ls` in your computer's terminal. If `cauldron` already points to the local engine, continue to the build. If the context is missing and your local engine uses the standard Unix socket, create it once.

```sh
docker context create cauldron --docker "host=unix:///var/run/docker.sock"
docker --context cauldron version
```

If your engine uses another socket, substitute its endpoint from `docker context ls`. Check that the version command shows both a client and a server before starting the build.

## Build and open the editor

Start by checking the tools in the shell you'll use for the build. From the repository root, load [`tools/env.sh`](../../tools/env.sh). It puts Cauldron's build tools first on `PATH` and selects the Docker context for this shell, `colima-cauldron` on macOS or `cauldron` on Linux.

```sh
. tools/env.sh
docker version
wasm-objdump --version
```

Check that Docker reports both client and server versions and `wasm-objdump` reports its version. Then start the build in the same shell.

```sh
tools/try.sh
```

[`tools/try.sh`](../../tools/try.sh) runs [`tools/build.sh`](../../tools/build.sh), starts the development server and opens the editor. Setup downloads Rust, Binaryen, wasm-bindgen and, when needed, Clang into `.cache`. Git worktrees share this directory.

Open the printed address in a Chromium-based browser if the editor did not open there. In a fresh profile, select **Open Terminal** under **Get started** and run `docker ps`. Look for the `cauldron/terminal` image. The shell usually starts in `/root`, which you can check with `pwd`. Opening a volume can change the working directory. [Quick start](../quick-start.md) checks that you can reopen a note in Cauldron Home.

Return with the same profile, address and port. Other origins and the browser extension have separate storage.

To move environments between installations, see [Moving work between installations](../using/saving.md#moving-work-between-installations).

## Reload editor changes

The development server rebuilds the editor page when you change it. To try a change to the [container views](../../desktop/README.md), edit `desktop/src`. For the surrounding [editor page](../../editor/README.md#editor-directories), edit `editor/web`. Wait for the [development server](../../editor/web/dev.ts) to report a successful rebuild.

Reloading the [tab that owns the engine](../../editor/README.md#engine-ownership-across-tabs) interrupts programs across connected tabs. A command can finish while file writes are still pending. Save changes in every tab, choose [Suspend](../using/saving.md#suspending-and-resuming) and wait for **Suspended**. If the checkpoint fails, keep the tabs open and postpone the reload. Changes to the runtime can prevent a checkpoint from resuming.

Reload the page and select **Resume** if prompted. Check the changed view. Press Ctrl+C to stop the server. To restart it, run `npm run dev` in `editor/`.

For changes to Baba Yaga (`kernel/`), the engine or VS Code patches, stop the server and run `tools/try.sh` again. To build without starting a server, run `tools/build.sh`. It writes the site to `editor/dist/web/`, the unpacked extension to `extension/dist/chrome-mv3/` and the extension ZIP to `editor/dist/web/cauldron-extension.zip`.

## Run tests

Run the [test suites](../../tests/README.md) in the shell where you sourced `tools/env.sh`. Start in the repository root unless a step names another directory.

- Run `node templates/check.ts` to check the [templates](../../templates/README.md) and their image lists. This works before the first build.
- After building, `tools/check.sh desktop` checks TypeScript and runs the Node.js tests for the container views. [`tools/check.sh`](../../tools/check.sh) lists the other targets and writes logs to `.work/check/`.
- Run `npm run test:machine` in `editor/` for [browser tests](../../editor/tests/machine.test.mjs) with Alpine and nginx. These tests pull images and use a temporary Chrome profile. They check terminal output and the nginx welcome page in Preview.
- The [Linux compatibility suites](../../tests/README.md#linux-compatibility-suites) compare Cauldron with real Docker on Alpine, Python, nginx, Redis, Postgres and Node. Check the [test prerequisites](../../tests/README.md#run-tests) first. The runner uses `colima-cauldron` even on Linux, and the guest tests need arm64 compiler containers and the registry mirror at `127.0.0.1:5001`.

### Browser integration

Use a disposable environment in the full local build for the manual checks. The development server's `--stand-ins` option supplies simulated containers and a small shell for interface work. Use the default runtime for the checks below.

- In Cauldron's terminal, check that `cauldron run alpine` succeeds and `cauldron run alpine echo hi` prints `hi`.
- Run `cauldron compose up` in an environment with an app and Redis. Check that the app reaches Redis and opens in Preview. Open the app container's files and terminal in VS Code.
- Run `node tests/story/run.ts` to check the [development workflow](../../tests/README.md#browser-stories) in Chrome. It uses a local test repository and registry to exercise editing, debugging, building, pushing and reopening an environment.
- Run `node tests/story/gallery.ts` with GitHub access to check the **Source** links and **Review** actions for Gitea, WordPress and pgAdmin.
- Run `node tests/story/run.ts community` for the [Gitea and PostgreSQL story](../../tests/README.md#browser-stories). It checks that the preview, saved SQL file and database row survive a reload.

Check each step in [`story.json`](../../tests/README.md#read-story-results). A `workaround` means the test intervened. To measure performance, compare [run times](../../tests/README.md#compare-run-times) on an idle computer.

## Release on GitHub Pages

The development build supplies a local Bridge executable and omits the installers by default. The [Pages release instructions](../../tools/pages/README.md#release) explain how to include all four [Bridge installers](../../bridge/README.md#build-the-installers) in the site and extension ZIP, package the site and check the deployment. The [Pages workflow](../../.github/workflows/pages.yml) takes `cauldron-pages.tar.gz` from a tagged release.

---

[Technical reference](../reference/README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
