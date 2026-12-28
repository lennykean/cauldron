# Developing Cauldron

[Documentation](../README.md)

Build Cauldron from a checkout to try a change in Chrome. The development server serves the workbench and starts the local [bridge](../../server/README.md#cauldron-bridge-connection) by default. To open an existing build, see [Installation](../installation/README.md).

Use the [source guide](components.md) to find the code behind an editor action, a container or a system call. [How Cauldron works](../how-it-works/README.md) follows a program across those parts.

## Build requirements

Use a Git checkout on macOS or a Linux distribution with glibc. [`tools/setup.ts`](../../tools/setup.ts) provides tools for arm64 and x64. The first build needs internet access and about 6 GB of memory for VS Code.

- Install Node.js 25 or later with npm, the Docker CLI and the WebAssembly Binary Toolkit (WABT).
- The build uses a C compiler, `make`, `patch`, Perl, `shasum`, `curl` and `tar` with gzip, bzip2 and xz support.
- On macOS, install Apple Command Line Tools and Colima. From the repository root, run [`tools/vm.sh`](../../tools/vm.sh) to start the `cauldron` VM and its registry mirror. The script requests 8 CPUs, 10 GiB of memory and a 60 GiB disk.
- On Linux, use GCC with Linux headers and install `unzip`. For the build, create a Docker context named `cauldron` that points to a local Docker Engine. The [compatibility tests](../../tests/README.md#run-tests) use a separate Docker context.

The build uses Docker to compile [OpenSSH, SQLite and Vim](../../cli/tools/linux/programs.ts) for the bundled terminal. Cauldron runs containers in the browser.

## Build and open the editor

Open a shell in the repository root. [`tools/env.sh`](../../tools/env.sh) selects the project toolchain and sets the build's Docker context in that shell to `colima-cauldron` on macOS or `cauldron` on Linux.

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

Open the printed address in Chrome if the editor did not open there. In a fresh profile, select **Open Terminal** under **Get started** and run `docker ps`. Look for the `cauldron/terminal` image. The shell usually starts in `/root`, which you can check with `pwd`. Opening a volume can change the working directory. [Quick start](../quick-start.md) checks that you can reopen a note in Cauldron Home.

Return with the same profile, address and port. Other origins and the Chrome extension have separate storage.

When [moving projects between installations](../using/saving.md#moving-work-between-installations), keep the original site data and copy protected Cauldron Home files separately. A [backup](../using/saving.md#downloading-a-backup) and password alone cannot recover those files. [Restoring a backup](../using/saving.md#restoring-a-backup) replaces data at the destination.

## Reload editor changes

Edit the [container views](../../desktop/README.md) in `desktop/src` or the [editor page](../../editor/README.md#editor-directories) in `editor/web`. Wait for the [development server](../../editor/web/dev.ts) to report a successful rebuild.

Reloading the [tab that owns the engine](../../editor/README.md#engine-ownership-across-tabs) interrupts programs across connected tabs. A command can finish while file writes are still pending. Save changes in every tab, choose [**Suspend**](../using/saving.md#suspending-and-resuming) and wait for **Suspended**. If the checkpoint fails, keep the tabs open and postpone the reload. Changes to the runtime can prevent a checkpoint from resuming.

Reload the page and select **Resume** if prompted. Check the changed view. Press Ctrl+C to stop the server. To restart it, run `npm run dev` in `editor/`.

For changes to the kernel, engine or VS Code patches, stop the server and run `tools/try.sh` again. To build without starting a server, run `tools/build.sh`. It writes the site to `editor/dist/web/`, the unpacked extension to `extension/dist/chrome-mv3/` and the extension ZIP to `editor/dist/web/cauldron-extension.zip`.

## Run tests

Choose a [test suite](../../tests/README.md) that exercises the changed behavior. Use the shell where you sourced `tools/env.sh` and start in the repository root unless a step names another directory.

- Run `node templates/check.ts` to check the [templates](../../templates/README.md) and their image lists. This works before the first build.
- After building, `tools/check.sh desktop` checks TypeScript and runs the Node.js tests for the container views. [`tools/check.sh`](../../tools/check.sh) lists the other targets and writes logs to `.work/check/`.
- Run `npm run test:machine` in `editor/` for [browser tests](../../editor/tests/machine.test.mjs) with Alpine and nginx. These tests pull images and use a temporary Chrome profile. They check terminal output and the nginx welcome page in Preview.
- The [Linux compatibility suites](../../tests/README.md#linux-compatibility-suites) compare Cauldron with real Docker on Alpine, Python, nginx, Redis, Postgres and Node. Check the [test prerequisites](../../tests/README.md#run-tests) first. The runner uses `colima-cauldron` even on Linux, and the guest tests need arm64 compiler containers and the registry mirror at `127.0.0.1:5001`.

### Browser integration

Use a disposable project in the full local build for the manual checks. The development server's `--stand-ins` option supplies simulated containers and a small shell for interface work. Use the default runtime for the checks below.

- In Cauldron's terminal, check that `cauldron run alpine` succeeds and `cauldron run alpine echo hi` prints `hi`.
- Run `cauldron compose up` in a project with an app and Redis. Check that the app reaches Redis and opens in **Preview**. Open the app container's files and terminal in VS Code.
- Run `node tests/story/run.ts` to check the [development workflow](../../tests/README.md#browser-stories) in Chrome. It uses a local test repository and registry to exercise editing, debugging, building, pushing and reopening a project.
- Run `node tests/story/gallery.ts` with GitHub access to check the **Source** links and **Review** actions for Gitea, WordPress and pgAdmin.
- Run `node tests/story/run.ts community` for the [Gitea and PostgreSQL story](../../tests/README.md#browser-stories). It checks that the preview, saved SQL file and database row survive a reload.

Check each step in [`story.json`](../../tests/README.md#read-story-results). A `workaround` means the test intervened. To measure performance, [compare run times](../../tests/README.md#compare-run-times) on an idle computer.

## Release on GitHub Pages

The development build supplies a local Bridge executable and omits the installers by default. The [Pages release instructions](../../tools/pages/README.md#release) explain how to include all four [Bridge installers](../../bridge/README.md#build-the-installers) in the site and extension ZIP, package the site and check the deployment. The [Pages workflow](../../.github/workflows/pages.yml) takes `cauldron-pages.tar.gz` from a tagged release.

---

[Technical reference](../reference/README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
