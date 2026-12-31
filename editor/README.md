# Cauldron web editor

[Documentation](../docs/README.md) / [Development](../docs/development/README.md)

The [Cauldron editor](../docs/how-it-works/workspace.md) lets you edit a file in VS Code and run it in a container without leaving your browser. The VS Code interface, called the workbench, runs in the page. The shell and your program run in the container.

For example, in the [editor walkthrough](../docs/using/editor.md#running-a-file) you save `sum.js` in the `shop` environment. The editor writes the file to a volume mounted at `/workspaces/shop`. **New Terminal** opens a shell there in `shop-dev`. When you run `node sum.js`, the Linux executable from the image reads the file and the terminal shows the sum of the numbers you saved.

The website and [browser extension](../extension/README.md) use the same workbench but run [separate engines](#engine-ownership-across-tabs) and keep separate data. For a shell without an environment, see the [quick start](../docs/quick-start.md).

## Editor architecture

What connects Explorer and the terminal to the same files? Cauldron's built-in [container tools](../extension/container-tools/README.md) send requests to the [container engine](../docs/how-it-works/engine.md). A [file provider](../extension/container-tools/src/fs-provider.ts) handles reads and writes. The engine asks the [runtime](../machine/README.md) to start programs and return their output. This works without installing a VS Code server in the container.

The workbench loads its built-in VS Code extensions in a sandboxed frame with a worker. They talk to the [engine worker](../core/web/worker.ts) through a message port. The runtime starts [Baba Yaga](../docs/how-it-works/kernel.md), Cauldron's Linux compatibility layer, and the workers that execute programs.

```mermaid
---
title: Container views in the web editor
---
flowchart TD
    workbench["VS Code workbench"] -->|loads| tools["Built-in container tools"]
    workbench -->|displays| view["Containers webview"]
    view -->|requests and actions| tools
    tools -->|message port| engine["Cauldron engine"]
    engine -->|runs programs in| container["Development container"]
```

A webview is a page inside the workbench. [`webview/index.html`](page/webview/index.html) relays messages to `sandboxed.html`, which holds the content of a [container view](../desktop/README.md). The Preview view embeds the app in another frame. [Installed VS Code extensions](#desktop-extension-host) run in a separate worker.

| Entry point | Responsibility |
|---|---|
| [`web/main.ts`](web/main.ts) | Starts the web page with the container runtime or stand-ins |
| [`openEditorPage`](web/page.ts) | Connects the editor to the engine and handles recovery on both the web page and the browser extension |
| [`openContainerEditor`](../extension/container-tools/page.ts) | Supplies the workspace, container tools, terminals and agent sessions |
| [`openEditor`](page/open-editor.ts) | Starts VS Code with the supplied extensions, commands and settings |
| [`web/engine.ts`](web/engine.ts) | Coordinates web tabs and connects clients and [previews](../preview/README.md) to the engine |

### Engine ownership across tabs

On the web, one tab holds the browser lock for the stored data and runs the engine. A shared worker in [`web/windows.ts`](web/windows.ts) connects the other tabs to the same containers. Closing a connected tab leaves the engine running as long as the tab holding the lock stays open.

Closing or reloading the tab that holds the lock interrupts running programs across tabs. The next tab to acquire the lock checks the saved state. If **Suspended** appears, choose **Resume** to continue. Without a usable checkpoint, **Resume** restarts programs from saved files.

In the browser extension, the [offscreen page](../extension/README.md#offscreen-engine-connections) runs the engine. Closing an editor tab leaves it running. Quitting the browser stops it. To move environments between the site and the extension, make a [backup](../docs/using/saving.md#downloading-a-backup) and copy personal files from Cauldron Home separately. Keep the originals and sign in again at the destination.

## Build and run the editor

For editor development, you can leave a server running that rebuilds the page as you edit. After checking the [build prerequisites](../docs/development/README.md), build Cauldron once and start that server from the same shell. Begin in the repository root.

```sh
. tools/env.sh
tools/build.sh      # every part and VS Code. Later, it only builds what has changed
cd editor
npm run dev         # serves the page, and builds it again after a change
```

Open the address printed by `npm run dev`. Reloading the tab that owns the engine interrupts programs and can discard recent changes from any connected tab, even after a command finishes. Save your work in every tab, choose [Suspend](../docs/using/saving.md#suspending-and-resuming) from the gear menu and wait for **Suspended**. If the checkpoint fails, postpone the reload. After reloading, select **Resume** if prompted.

To build just VS Code, run `npm run setup` and `npm run build` in `editor/`. All worktrees share a build cache. It keeps the last four combinations of `patches/` and `overlay/` so you can switch between worktrees without rebuilding VS Code each time.

For interface development, run `npm run dev -- --stand-ins` or append `?stand-ins` to the web page URL. The [simulated images and shell](../core/crates/stand-ins) start without a kernel. The images have no files. The [screenshot script](scripts/screenshots.mjs) uses those stand-ins for the view below.

![Workbench with a simulated database container and a simulated shell in web.](screenshots/page-dark.png)

### Editor commands and tests

Run these commands in `editor/`:

| Command | What it does |
|---|---|
| `npm run dev` | Serves the page and rebuilds on change (add `-- --stand-ins` for simulated containers or `-- --docker` for the [development proxy](../extension/README.md#docker-development-proxy)) |
| `npm run build:page` | Builds the web page into `dist/web` for `server/` |
| `npm run build:quick` | Rebuilds only the workbench in readable form (needs a full build first) |
| `npm test` | Checks editing, editor features and webviews with a demo container |
| `npm run test:page` | Tests the interface and container windows against stand-ins |
| `npm run test:machine` | Runs Alpine in the terminal and nginx in Preview with the container runtime and checks reload recovery |
| `npm run test:changes` | Verifies selected [VS Code customizations](#vs-code-customizations) against a full build |
| `npm run check` | Runs TypeScript type checks |

See [`editor/package.json`](package.json) for targeted integration suites (`test:git`, `test:languages`, `test:debug`, `test:needs`, `test:attack`, `test:stranger`, `test:installing`, `test:lock`, `test:secrets`, `test:ssh`, `test:bridge`, `test:open-vsx` and others; `test:bridge` requires a local build of [cauldron-bridge](../bridge/README.md#build-and-test-the-bridge)).

The [Windows background tests](background-test/README.md) measure activity in a test worker after the last Chrome window closes. The browser extension's [engine test](../extension/panel/test/engine.test.ts) checks container output while the side panel and editor are closed.

## Container and environment workspaces

An editor window can open an environment, a standalone container or Cauldron itself. This choice determines which files Explorer shows and where new terminals start.

To bookmark the `shop` environment, use `?project=shop`. For a specific container named `web` use `?container=web`. The URL parameter for an environment is still called `project`. `extension/container-tools/place.ts` finds the container. If it's stopped, select **Start**.

- Switching environments leaves the outer page and its engine connection in place. [`web/tab.ts`](web/tab.ts) loads the new workspace in its own frame and shows it when the first rows appear in Explorer. Back and Forward switch between workspaces.
- In an environment, VS Code uses the folder's address inside the container, such as `file:///workspaces/shop`. Terminals, search and [programs started by extensions](../extension/container-tools/README.md) use that container. Each workspace keeps its open files and layout.
- On Cauldron itself, use **Open Volume or Container…** in **Explorer** to add folders to the workspace.
- Opening a folder with `vscode.openFolder` reloads the workbench. Extensions use `vscode.workspace.updateWorkspaceFolders` to change folders without reloading.
- After an update two tabs can have different builds. They share storage, so only one build can own the engine. A new tab explains when it is waiting for an older tab to close. Restored tabs check the server for a newer build first (`web/version.ts`).
- Opening another environment after an update can load a frame from a different build. The current workspace stays open. Before opening the new environment, save your work in every tab and prepare for a [reload](#build-and-run-the-editor). If **Open Folder** has replaced the environment frame, **Return to Cauldron** goes back to an existing Home workspace. **Reload Cauldron** reloads the tab with the usual confirmation checks.
- **Developer: Restart Extension Host** reconnects the container tools to the running engine. **Developer: Reload Window** reloads the page.

### Engine message ports

If a built-in extension crashes, the editor restarts it and gives it a new channel to the engine. A message port transfers only once. `openEditor` calls the supplied `connect` function on each start, so the caller needs a fresh port ready before VS Code asks for it.

## Desktop extension host

An installed VS Code extension can launch a language server in a development container and show completions in the editor. The [extension host](../docs/how-it-works/workspace.md#vs-code-extension-host) runs the extension’s JavaScript in a browser worker. Cauldron supplies the [Node.js APIs](../node/README.md) the extension uses to talk to the container. Desktop and web extensions share this host on both the website and the browser extension.

**What happens after you select Install**

1. The editor looks for a Linux arm64 or universal build and reports when neither is available. Open VSX signs the archive. A signature mismatch requires your approval (`signatures.ts`). The editor caches the archive in the browser (`installedExtensions/packs.ts`).
2. When the environment opens, the worker starts VS Code's desktop extension host.
3. The host extracts the [extension](../extension/extension-packs/README.md) into `~/.cauldron/extensions/PUBLISHER.NAME-VERSION` in each new container. Extension data goes in `~/.cauldron/data`.
4. File, process and network requests share one channel to [helper programs](../extension/container-tools/door) in the development container. These helpers exit with the host.

Some extensions build missing tools from source. If the dev environment has `go`, Cauldron supplies any missing `gopls` and `dlv` binaries before the extension host starts. The container's own tools come first in `PATH`. See [`LOOKED_FOR`](../extension/container-tools/ready/programs.ts).

If an extension starts a program that keeps the processor busy for at least 30 seconds, the [status bar](../extension/container-tools/src/busy.ts) shows its command and elapsed time. Click the indicator to open **Programs that extensions have started**. Choose the **End** entry for a command to stop that program and its child processes.

If the editor asks whether to start installed extensions, choose **Allow** to run them or **Keep Extensions Off** to disable them. If a browser build is already installed, it runs first. VS Code replaces it with the Linux build unless its version is pinned.

The host handles extensions through the same interfaces regardless of publisher. In a window without an environment or container, installed extension code cannot start.

If an extension fails to start or needs a missing Node.js feature, the [editor notification](overlay/src/vs/code/browser/installedExtensions/failures.ts) offers **Show Log** and **Show Extension**. The editor can also warn about [native Node.js add-ons](../docs/using/editor.md#installing-vs-code-extensions) (`.node` files) at installation. Features that do not use the add-on may still work.

For a container based on Alpine, the editor selects the extension's Alpine build when available. When an extension specifies an icon by its path inside the container, the editor loads the icon from the store (`installedExtensions/pictures.ts`).

### Install an extension from a VSIX file

Choose **Install from VSIX...** in the **Extensions** menu or the Command Palette. The command offers files on your computer and in the environment folder. You can also right-click a [VSIX file](../docs/using/editor.md#installing-vs-code-extensions) in the environment or drop it on the Extensions list.

- Check the file before installing. The prompt shows the source, the name, ID, version and publisher claimed by the file and any additional extensions to install from Open VSX. Cauldron refuses IDs reserved for its own extensions or built into VS Code.
- Manual installation shares one version across environments. If the file has the same ID as an installed extension, it replaces that version in all environments. It inherits any settings and logins saved under that ID, even after an uninstall. The [installation prompt](overlay/src/vs/code/browser/installedExtensions/fromFile.ts) warns about these cases.
- **Only in This Environment** enables the extension and any new dependencies in the current environment. The installed version remains shared. Choose **In All Environments** to enable them everywhere. A file from the computer offers **Install**, which enables them across environments.
- **Extension permissions.** Cauldron applies the same restrictions to extensions from files and Open VSX. The editor identifies a [local package](overlay/src/vs/code/browser/installedExtensions/fileAddress.ts) by its address, `cauldron-vsix:/HASH/ID-VERSION/extension`. The [installation tests](tests/from-file.test.mjs) check that an extension cannot install a VSIX file through a command, link or keyboard shortcut.
- **Updates.** The editor skips store updates for extensions installed from a file. To update one, install the new VSIX.
- **Storage.** Cauldron keeps a copy of the VSIX in the `extension-files` cache until you remove or replace the extension. If you clear browser data, reinstall it from the original file.
- **File limits.** Cauldron accepts VSIX files up to 500 MiB. Its [archive reader](../extension/extension-packs/README.md) allows up to 50,000 entries and 2 GiB of uncompressed data. It rejects paths outside the extension folder and extracts symbolic links as ordinary files.

Some extensions from Open VSX download a package into the environment and ask to replace themselves. In the [replacement prompt](overlay/src/vs/code/browser/installedExtensions/replacing.ts), **Install in This Environment** runs the replacement in this environment only. Other environments keep the Open VSX version. The environment remembers approval for an identical file. If the package contents change, Cauldron asks again. **Don't Install** blocks further replacement requests from that extension until the page reloads. `npm run test:replacing` checks that the replacement runs after a reload and that a newer version prompts again.

### Built-in extension dependencies

GitLens needs the Git extension and Vue needs TypeScript. An installed extension can only call extensions in the same worker. Cauldron normally runs its built-in tools in a separate worker because they have access to the engine.

When a dependency is needed, Cauldron offers to run VS Code's original version alongside the installed extension. The prompt stays open until you answer. Several extensions can share a single prompt. After you approve and choose **Restart Extensions**, that version replaces Cauldron's version. Disabling or removing the last extension that needs it brings Cauldron's version back at the next start.

- **Detection.** Cauldron checks requests to `getExtension` and manifest entries for contributions such as TypeScript plugins or Markdown preview styles. The manifest schemas come from VS Code's extensions. A manifest alone can miss dependencies such as Vue’s use of TypeScript.
- **Startup order.** Vue changes the TypeScript extension as it loads. To make that work in a new container, the host writes the built-in extension files before starting installed extensions and waits for all installed files before starting the built-in dependencies.
- **Unavailable dependencies.** The editor identifies unsupported dependencies such as login handlers or extensions with platform-specific binaries.
- **Sign-in.** VS Code prompts by extension name before sharing a login. For GitHub, you create a token on GitHub and paste it into the prompt. The approved extension receives the token. It is separate from Git's saved login and expires from the session on reload. If no provider is available, **Sign in** explains why.

`installedExtensions/builtIns.ts` decides all of this, [extension-packs](../extension/extension-packs/README.md#built-in-vs-code-extensions) makes the archive, and `npm run test:built-ins` and `npm run test:contributes` try it.

Our own [language servers](../extension/languages/README.md) step back for a language as soon as an installed extension registers definitions, completion and hover for it, and come back when that is gone (`installedExtensions/languages.ts`). Extensions that do less, such as linters, are next to ours: VS Code shows what both say.

## Extension and webview isolation

The editor page owns the connection to the engine and the browser storage for this installation. VS Code extensions and webviews run on separate origins. They can reach only the resources the editor makes available to them.

- Extensions run in a frame whose origin is `null`: no Chrome APIs, no IndexedDB, no `localStorage`, no private file system.
- Installed extensions share a second worker that starts with the first installed extension. They have no direct engine connection or browser network access. A helper in the development container handles network requests under the container's permissions. The editor checks calls against the rules in `overlay/src/vs/code/browser/installedExtensions/`. Installed extensions cannot read the exports of a built-in extension in the other worker.
- Login prompts identify the extension by name and ID. If you approve, the extension gets the credential itself. Other extensions in the same worker could also read it.
- Webviews on the [local page server](../server/README.md) each have their own origin, such as `http://webview-1ab2….cauldron.localhost:2739`. This allows the embedded Preview to use a service worker. The `webviews` option of `openEditor` provides the addresses.
- Webviews on the static site and in the browser extension use sandboxed content with the origin `null`. The browser extension lists both pages as sandboxed in its manifest. [Preview on these installations](../docs/using/networking.md#open-preview) requires cauldron-bridge.
- The frames load VS Code's files from another origin, so the server has to send `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`. `server/` does, and it answers for the names of webviews.
- The page needs `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless`. Without them, there is no shared memory.
- The page must not set `color-scheme`. Chrome puts an opaque white background behind frames whose color scheme is different.

Chrome blocks shared memory between the workbench and the VS Code extensions because they have different origins. They communicate through messages.

## VS Code customizations

The "Without it" column below describes the expected effect of removing each setting. [`npm run test:changes`](tests/take-away.mjs) checks a baseline and then removes one of eight changes per run. It covers patches 02 through 05, starting workers from packed files, reading packed files with `fetch`, and the `credentialless` and `clipboardRead` manifest settings.

### Settings and permissions

| Change | Without it |
|---|---|
| `cross_origin_embedder_policy` is `credentialless`, not `require-corp` | Pictures from other sites do not load, such as the icons from Open VSX |
| The `clipboardRead` permission of the browser extension | The Paste command does nothing |
| `webviewEndpoint` in `open-editor.ts` | VS Code can use its default Microsoft webview server |
| `extensionsGallery` in `open-editor.ts` | There is no extension gallery |

### Workbench additions and patches

Cauldron layers its VS Code customizations in two directories, targeting the VS Code commit pinned in [`scripts/paths.mjs`](scripts/paths.mjs):

- **`overlay/`** adds new files without altering existing VS Code modules: the workbench entry point and [Agent panel](../extension/container-tools/README.md#coding-agent-sessions) (`chromeExtension/`), Linux container path behavior (`base/common/containerPlatform.ts`), the installed-extension permission wall and desktop host (`installedExtensions/`), Local History protection before custom-editor saves (`customEditorHistory.ts`) and sandboxed webview resource loading (`pre/sandboxed-resources.js`). The outer webview page lives separately in `page/webview/`.
- **`patches/`** holds small numbered patches applied on top of upstream VS Code for sandboxed extension hosts and webviews, container filesystems and server-less terminals, OSC 52 clipboard support, desktop extension loading and VSIX install, keyboard-focus protection during login prompts and custom-editor pre-save backups. Each patch starts with a header comment explaining its purpose and what breaks without it.

## Editor limitations

- Extensions with platform-specific binaries can fail to install or run. The editor reports incompatible extensions before or just after installation.
- **Browser storage in VS Code extensions.** IndexedDB and `localStorage` are blocked, and in the browser extension also in webviews. VS Code's own storage for extensions works.
- **Logins in Simple Browser.** Chrome loads other sites there without their cookies. Chrome blocks frames that a webview adds later as text, with `innerHTML`; those whose `src` a script sets load.
- Webviews of installed extensions on the static site and in the browser extension miss files that their scripts load later, with `import` or `fetch`, and cannot show a server of the container. These features need the webview origins supplied by the full local page server.
- Ctrl+W, Ctrl+N and Ctrl+T may trigger Chrome's own shortcuts in a normal tab.
- Jupyter starts a Jupyter server because its direct connection to the kernel requires native code. It asks to install `notebook`. Use a non-root user and a Python version with a compatible `pyzmq` package for the container's architecture.
- SonarQube can report Python issues and secrets while missing JavaScript issues. If the log says `Embedded plugin not found: js`, the server has no JavaScript rules.

VS Code makes two kinds of requests by itself: types from the npm registry when a TypeScript file is open, and descriptions of well-known JSON files from schemastore.org. The container tools turn both off.

## Update VS Code

1. Update the version and commit in [`scripts/paths.mjs`](scripts/paths.mjs) and the archive checksum in [`scripts/source.mjs`](scripts/source.mjs).
2. Run `npm run setup` and `npm run build`. The build stops at the first patch that does not apply.
3. Run the test suites in [`editor/package.json`](package.json), including `npm test`, `test:page`, `test:machine`, `test:changes` and the targeted integration suites (such as `test:calls`, `test:built-ins`, `test:installing` and `test:custom-editors`).

## Editor directories

| Folder | Contents |
|---|---|
| `web/` | The page that people open |
| `page/` | What opens VS Code in any page: `open-editor.ts`, the outer page of webviews, and the manifest for the browser extension |
| `overlay/` | Files that are added to VS Code's source |
| `patches/` | Changes to VS Code's source, with the reason at the top of each |
| `scripts/` | Setup and build of VS Code |
| `tests/` | Tests. `tests/extension/` has the demo container |
| `background-test/` | Windows tests of worker activity after Chrome's last window closes |
| `dist/` | `editor/` (VS Code), `web/` (the page), and `test-extension/` |

VS Code is under the MIT license, see `vscode-LICENSE.txt`.

---

[Development](../docs/development/README.md) | [Documentation](../docs/README.md) | [Cauldron overview](../README.md)
