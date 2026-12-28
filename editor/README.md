# Cauldron web editor

[Documentation](../docs/README.md) / [Development](../docs/development/README.md)

VS Code's web workbench displays [the editor, Explorer and terminal](../docs/how-it-works/workspace.md) in the browser. The built-in [container tools](../extension/container-tools/README.md) connect them to the engine without a VS Code server.

For example, save [`sum.js`](../docs/using/editor.md#running-a-file) in `shop`. The [file provider](../extension/container-tools/src/fs-provider.ts) writes to the project volume mounted at `/workspaces/shop`. **New Terminal** starts a shell in that folder in `shop-dev`. When you run `node sum.js`, Node.js from the container image reads that file and the workbench displays `The sum is 6`.

The web page and [Chrome extension](../extension/README.md) use the same workbench. They differ in [where the engine runs](#engine-ownership-across-tabs) and keep separate data. To open a shell without a project, see the [quick start](../docs/quick-start.md).

## Editor architecture

The workbench loads Cauldron's built-in VS Code extensions in a sandboxed frame with a worker. The container tools use a message port to send file and container requests to the [engine](../docs/how-it-works/engine.md). The [engine worker](../core/web/worker.ts) uses the [TypeScript runtime](../machine/README.md) to start [Baba Yaga](../docs/how-it-works/kernel.md), Cauldron's kernel, and the workers that execute programs.

```mermaid
---
title: Container views in the web editor
---
flowchart TD
    workbench["VS Code workbench"] -->|loads| tools["Built-in container tools"]
    workbench -->|displays| view["Containers webview"]
    view -->|requests and actions| tools
    tools -->|message port| engine["Cauldron engine"]
    engine -->|runs programs in| container["Project container"]
```

A webview is a page inside the workbench. [`webview/index.html`](page/webview/index.html) relays messages to `sandboxed.html`, which holds the content of a [container view](../desktop/README.md). The Preview view embeds the app in another frame. [Installed VS Code extensions](#desktop-extension-host) run in a separate worker.

| Entry point | Responsibility |
|---|---|
| [`web/main.ts`](web/main.ts) | Starts the web page with the container runtime or stand-ins |
| [`openEditorPage`](web/page.ts) | Connects the editor to the engine and handles recovery on both the web page and the Chrome extension |
| [`openContainerEditor`](../extension/container-tools/page.ts) | Supplies the workspace, container tools, terminals and agent sessions |
| [`openEditor`](page/open-editor.ts) | Starts VS Code with the supplied extensions, commands and settings |
| [`web/engine.ts`](web/engine.ts) | Coordinates web tabs and connects clients and [previews](../preview/README.md) to the engine |

### Engine ownership across tabs

On the web, one tab holds the browser lock for the stored data and runs the engine. A shared worker in [`web/windows.ts`](web/windows.ts) connects the other tabs to the same containers. Closing a connected tab leaves the engine running as long as the tab holding the lock stays open.

Closing or reloading the tab that holds the lock interrupts running programs across tabs. The next tab to acquire the lock checks the saved state. If **Suspended** appears, choose **Resume** to continue. Without a usable checkpoint, **Resume** restarts programs from saved files.

In the Chrome extension, the [offscreen page](../extension/README.md#offscreen-engine-connections) runs the engine. Closing an editor tab leaves it running. Quitting the browser stops it. To move projects between the site and the extension, [back up your work](../docs/using/saving.md#downloading-a-backup) and copy personal files from Cauldron Home separately. Keep the originals and sign in again at the destination.

## Build and run the editor

Check the [build prerequisites](../docs/development/README.md), then run these commands from the repository root.

```sh
. tools/env.sh
tools/build.sh      # every part and VS Code. Later, it only builds what has changed
cd editor
npm run dev         # serves the page, and builds it again after a change
```

Open the address printed by `npm run dev`. Reloading the tab that owns the engine interrupts programs and can discard recent changes from any connected tab, even after a command finishes. [Save your work](../docs/using/saving.md) in every tab, choose [**Suspend**](../docs/using/saving.md#suspending-and-resuming) from the gear menu and wait for **Suspended**. If the checkpoint fails, postpone the reload. After reloading, select **Resume** if prompted.

`npm run setup` and `npm run build` are the steps for VS Code alone. They work in the project's cache, which all worktrees share. There is one build for each state of `patches/` and `overlay/`, and the last four of them stay. So a worktree with other patches does not make the others build again.

For interface development, run `npm run dev -- --stand-ins` or append `?stand-ins` to the web page URL. The [simulated images and shell](../core/crates/stand-ins) start without a kernel. The images have no files. The [screenshot script](scripts/screenshots.mjs) uses those stand-ins for the view below.

![Workbench with a simulated database container and a simulated shell in web.](screenshots/page-dark.png)

### Editor commands and tests

Run these commands in `editor/`.

| Command | What it does |
|---|---|
| `npm run dev` | Serves the page. After a change, load it again |
| `npm run dev -- --stand-ins` | Serves the page with the simulated shell and images |
| `npm run dev -- --docker` | The same with the containers of a real Docker, through the [development proxy](../extension/README.md#docker-development-proxy) |
| `npm run build:page` | Only builds the page, into `dist/web`. `server/` serves it |
| `npm test` | Checks editing, editor features and webviews with a demo container and files in memory |
| `npm run test:page` | The interface, with the engine and the stand-ins, and windows that work in a container. Then VS Code with the demo container as a web page |
| `npm run test:machine` | Runs Alpine in the terminal and nginx in Preview with the container runtime, then checks both after a reload. The images come from the project's mirror if there is one, otherwise from Docker Hub |
| `npm run test:git` | Exercises [Source Control](../extension/git) through clone, branch, commit, publish, pull, conflict resolution, push and rebase. The Git server is in another container |
| `npm run test:languages` | Python and Go with the packages of a service: completion, errors, definitions, and what happens when the service starts again |
| `npm run test:debug` | Checks F5, breakpoints and variables in JavaScript, TypeScript and Python. Tests attachment to running programs across containers, including uvicorn, Flask and gunicorn |
| `npm run test:needs` | A project whose `.cauldron` file needs a variable and a folder: the question, the containers that then have both, and the same after a reload |
| `npm run test:attack` | What a stranger's project, a build, an app in a preview, an extension and a link try to get, and what they can reach at most. The results are in [docs/logins.md](../docs/logins.md) |
| `npm run test:repository` | What a stranger's repository says in its `.vscode` folder and its README: programs in other projects or in Cauldron's own terminal, and commands of Cauldron |
| `npm run test:python-install` | Somebody without Python installs the extension for it, lets it install uv and Python, loads the window again, and runs a file with the button above it. The packages, uv and Python come from the internet |
| `npm run test:stranger` | An extension from the store that tries to get out of its project: the container tools and their port, files, terminals, settings, commands and messages by hand. It also does what ordinary extensions do. `tests/store.mjs` is the store. And extensions with the ID of a built-in one and a higher version, which try to take its place |
| `npm run test:installing` | Extensions for the desktop, made for these tests: that the archive comes and goes with them, what the page says when one does not install or start, the build for Alpine, whose language server answers, files in webviews, servers of extensions, what one hears that starts later than the others, and what the switch means for those that are installed already. Needs `zip` |
| `npm run test:built-ins` | Installed extensions that need one of VS Code's own: the question, one Git and one TypeScript, going back to ours, and logins that nobody offers |
| `npm run test:computer` | What an installed extension finds in the container of its project: the shell that it can start |
| `npm run test:contributes` | Installed extensions that only name a plugin for one of VS Code's own in their manifest: the question, and the plugin at work |
| `npm run test:custom-editors` | Editors that an installed extension brings: saving, a reload, and that their tabs work again after the extensions have ended or started again |
| `npm run test:calls` | Whether somebody has decided about each call that an installed extension can make: see `overlay/src/vs/code/browser/installedExtensions/`. Needs VS Code's source |
| `npm run test:keyboard` | While a question is open, no key reaches a terminal, the editor or an app in a frame. The page is as slow as on a busy PC |
| `npm run test:push` | A project from a private repository, a push from Source Control and from the terminal, and the same after a reload: somebody signs in once, and the container never sees the login. The Git server is on this PC |
| `npm run test:lock` | The logins, variables and files behind a password, a passkey or a key that the browser keeps: what a copy of the profile has of them, and when somebody is asked |
| `npm run test:secrets` | The page *Logins and Secrets*: from the menu of the gear, each kind that somebody can add, a project that uses it, taking back, removing, and the lock. The browser finds no server but those on this PC |
| `npm run test:projects` | *Let shop use blog?*: Never, *Asks first* and Always on the page Access, with `docker` and with a port, and what ends a question |
| `npm run test:ssh` | Git and SSH with a key that the container never sees, against OpenSSH's server in a container |
| `npm run test:programs` | Somebody signs in in Claude Code in one project, and the next ones ask whether they may use it |
| `npm run test:deploy` | A push to a registry that wants a login: signing in for it, `docker login`, builds and Compose with a private image, and what another project gets of it |
| `npm run test:bridge` | The switch for cauldron-bridge: a container needs it, the test runs the command that the page shows, and the published port opens on the PC. Requires a [local build of cauldron-bridge](../bridge#build-and-test-the-bridge) |
| `npm run test:apps` | A Flask app with server-sent events, and Vite with hot reload, in previews. They get their packages from the internet, which takes some minutes |
| `npm run test:shared-memory` | Whether a page of the extension can share memory with a worker in the offscreen page |
| `npm run test:typing` | Whether an extension that shows something leaves the keyboard to somebody who types, and gets it when they have asked. And whether the first page can be typed into at once |
| `npm run test:open-vsx` | Installs Vim from Open VSX and types in it. Run it after each change to the wall |
| `npm run test:changes` | Checks eight selected [VS Code customizations](#vs-code-customizations) against a full build. Requires network access for Open VSX icons |
| `npm run check` | Types |
| `npm start` | Opens VS Code with the demo container in a window |
| `npm run build:quick` | Builds only the workbench, in a readable form. Needs a full build first |

The [Windows background tests](background-test/README.md) measure activity in a test worker after the last Chrome window closes. The Chrome extension's [engine test](../extension/panel/test/engine.test.ts) checks container output while the side panel and editor are closed.

## Container and project workspaces

A window opens in a project, another container or Cauldron itself. Bookmark `?project=shop` for an existing dev environment or `?container=web` for a container named `web`. `extension/container-tools/place.ts` finds the container. If it is stopped, select **Start**.

- **Switching projects** leaves the outer page and its engine connection in place. [`web/tab.ts`](web/tab.ts) loads the new workspace in its own frame and shows it when the first rows appear in Explorer. Back and Forward switch between workspaces.
- **In a project**, VS Code uses the folder's address inside the container, such as `file:///workspaces/shop`. Terminals, search and [programs started by extensions](../extension/container-tools/README.md) use that container. Each workspace keeps its open files and layout.
- **On Cauldron itself,** use **Open Volume or Container…** in **Explorer** to add folders to the workspace.
- **Opening a folder** with `vscode.openFolder` reloads the workbench. Extensions use `vscode.workspace.updateWorkspaceFolders` to change folders without reloading.
- **After an update, tabs of two versions can be open.** They share what is stored, so only one of them can have the engine. A page that waits for an older one says so, and goes on when that tab is closed. A tab that the browser brings back asks the server first whether its copy of the page is still the right one (`web/version.ts`).
- **Opening another project after an update** can load a frame from a different build. The current workspace stays open. Before opening the new project, [save work in all tabs and prepare for a reload](#build-and-run-the-editor). If **Open Folder** has replaced the project frame, **Return to Cauldron** goes back to an existing Home workspace. **Reload Cauldron** reloads the tab with the usual confirmation checks.
- **Developer: Restart Extension Host** reconnects the container tools to the running engine. **Developer: Reload Window** reloads the page.

### Engine message ports

VS Code hands a message port to an extension when it starts it. A port can only be handed over once, and extensions start again after a crash. So `openEditor` takes a function, `connect`, and calls it each time. VS Code cannot wait for the answer, so the next port has to be ready already.

## Desktop extension host

The [VS Code extension host](../docs/how-it-works/workspace.md#vs-code-extension-host) runs installed extensions in a browser worker with a [Node.js runtime](../node/README.md). Desktop and browser extensions share this host. For example, an extension can start a language server in the project container and display completions in the workbench. The host works the same way on the web page and in the Chrome extension.

1. Somebody clicks Install. The page takes the build for Linux on arm64, or the one for all systems, and keeps the archive in the browser's cache (`installedExtensions/packs.ts`). If there is no such build, the page of the extension says so before. Open VSX signs each archive, and one with another signature is only installed if somebody wants that (`signatures.ts`).
2. When the project opens, the worker starts VS Code's desktop extension host for the installed extensions.
3. The host writes the files of the extension into the container, `~/.cauldron/extensions/PUBLISHER.NAME-VERSION`, see [extension-packs](../extension/extension-packs/README.md). A new container gets them again. What an extension saves is next to it, in `~/.cauldron/data`.
4. File, process and network requests pass through a single port to [helper programs](../extension/container-tools/door) in the project container. The helpers exit with the host.

Some extensions build missing tools from source. If the dev environment has `go`, Cauldron supplies any missing `gopls` and `dlv` binaries before the extension host starts. The container's own tools come first in `PATH`. See [`LOOKED_FOR`](../extension/container-tools/ready/programs.ts).

If an extension starts a program that keeps the processor busy for at least 30 seconds, the [status bar](../extension/container-tools/src/busy.ts) shows its command and elapsed time. Click the indicator to open **Programs that extensions have started**. Choose the **End** entry for a command to stop that program and its child processes.

If the editor asks whether to start installed extensions, choose **Allow** to run them or **Keep Extensions Off** to disable them. If a browser build is already installed, it runs first. VS Code replaces it with the Linux build unless its version is pinned.

The host handles extensions through the same interfaces regardless of publisher. In a window without a project or container, installed extension code cannot start.

If an extension fails to start or needs a missing Node.js feature, the [editor notification](overlay/src/vs/code/browser/installedExtensions/failures.ts) offers **Show Log** and **Show Extension**. The editor can also warn about [native Node.js add-ons](../docs/using/editor.md#installing-vs-code-extensions) (`.node` files) at installation. Features that do not use the add-on may still work.

In a project on Alpine, an extension comes in its build for Alpine, if there is one. Icons that an extension names by their place in the container come from the store (`installedExtensions/pictures.ts`).

### Install an extension from a VSIX file

Choose **Install from VSIX...** in the **Extensions** menu or the Command Palette. The command offers files on your computer and in the project folder. You can also [right-click a project file or drop a file on the Extensions list](../docs/using/editor.md#installing-vs-code-extensions).

- **Check the file before installing.** The prompt shows the source, the name, ID, version and publisher claimed by the file and any additional extensions to install from Open VSX. Cauldron refuses IDs reserved for its own extensions or built into VS Code.
- **Manual installation shares one version across projects.** If the file has the same ID as an installed extension, it replaces that version in all projects. It inherits any settings and logins saved under that ID, even after an uninstall. The [installation prompt](overlay/src/vs/code/browser/installedExtensions/fromFile.ts) warns about these cases.
- **Only in This Project** enables the extension and any new dependencies in the current project. The installed version remains shared. Choose **In All Projects** to enable them everywhere. A file from the computer offers **Install**, which enables them across projects.
- **It is behind the same wall** as those from the store. Its address is `cauldron-vsix:/HASH/ID-VERSION/extension`, which is none of the page (`fileAddress.ts`). An extension cannot install a file, by any command, link or key: `tests/from-file.test.mjs` tries.
- **It has no updates,** and VS Code does not look for its ID in the store.
- The page reads the file once and keeps it in the browser, in a cache of its own (`extension-files`), until somebody removes the extension. Nobody can send it again, so if the browser clears its data, the file has to be installed again.
- At most 500 MB, with 50,000 files that have 2 GB together. The reader refuses paths that lead out of the folder, and makes ordinary files of links: `extension/extension-packs`.

Some extensions from Open VSX download a package into the project and ask to replace themselves. In the [replacement prompt](overlay/src/vs/code/browser/installedExtensions/replacing.ts), **Install in This Project** runs the replacement in this project only. Other projects keep the Open VSX version. The project remembers approval for an identical file. If the package contents change, Cauldron asks again. **Don't Install** blocks further replacement requests from that extension until the page reloads. `npm run test:replacing` checks that the replacement runs after a reload and that a newer version prompts again.

### Built-in extension dependencies

Some extensions use one that VS Code brings along: GitLens needs Git, and Vue needs TypeScript. An extension can only use what runs in its own worker, and ours are in the other one, because they have a way to the engine.

- **Who needs one** shows when it asks (`getExtension`), or in its manifest: many extensions only name a plugin for TypeScript or a style for the preview of Markdown there, which VS Code's own one reads. The names that count are from the schemas of VS Code's own ones, which describe them for those who write a manifest. The manifest alone is not enough, because Vue's declares nothing. No list of extensions is in our code.
- **The person decides, once:** *'GitLens' can work together with 'Git'.* Until then the extension may show nothing, so the question stays until somebody answers. Several extensions share one question. After **Restart Extensions**, VS Code's own unchanged one runs next to it, behind the same wall, and ours does not run. So there is one Git and one TypeScript, never two. When the last one that needs it is removed or switched off, ours is back at the next start.
- **Its files are there first.** Vue changes the code of VS Code's TypeScript while it loads. So no installed extension starts before VS Code's own are written into the container, as on a computer, and VS Code's own only start when the files of all installed ones are there. Otherwise the change would come too late. That matters once for each new container.
- **What cannot be there** is named to the person: extensions that handle logins, and those with parts for a processor.
- **Logins:** an installed extension asks for one with VS Code's own API, and the person agrees for it by name. For GitHub, VS Code's own extension runs in our worker: the person makes a token on GitHub's page and pastes it, and the extension that they have allowed gets it. It is not the login of Git, and it is gone after a reload. If nobody offers a login, the page says so when somebody clicks on *Sign in*.

`installedExtensions/builtIns.ts` decides all of this, [extension-packs](../extension/extension-packs/README.md#built-in-vs-code-extensions) makes the archive, and `npm run test:built-ins` and `npm run test:contributes` try it.

Our own [language servers](../extension/languages/README.md) step back for a language as soon as an installed extension registers definitions, completion and hover for it, and come back when that is gone (`installedExtensions/languages.ts`). Extensions that do less, such as linters, are next to ours: VS Code shows what both say.

## Extension and webview isolation

VS Code extensions and webviews never have the origin of the page, because everything that Cauldron stores is there. They only reach what the editor passes to them.

- **Extensions** run in a frame whose origin is `null`: no Chrome APIs, no IndexedDB, no `localStorage`, no private file system.
- **Installed extensions** have a second worker, which starts with the first of them. It gets no port of ours. The browser gives it no network at all: it reaches what the container of its project reaches, through a program there. When one asks for a login with VS Code's own API, the question has the real name and the ID of the extension, and says that it gets the login itself and that others next to it could get it too. VS Code's side only does for it what a list allows: `overlay/src/vs/code/browser/installedExtensions/`. An extension there cannot get the exports of one of ours, such as `vscode.git`, because they are in the other worker.
- **Webviews served by the [local page server](../server/README.md)** have names of their own, such as `http://webview-1ab2….cauldron.localhost:2739`. An app in a preview would have the origin `null` as well if the webview around it had, and no service worker, so there would be no preview. The option `webviews` of `openEditor` says where they are.
- **Webviews on the static site and in the Chrome extension** use sandboxed content with the origin `null`. The Chrome extension lists both pages as sandboxed in its manifest. [Preview on these installations](../docs/using/networking.md#open-preview) requires cauldron-bridge.
- The frames load VS Code's files from another origin, so the server has to send `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`. `server/` does, and it answers for the names of webviews.
- The page needs `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless`. Without them, there is no shared memory.
- The page must not set `color-scheme`. Chrome puts an opaque white background behind frames whose color scheme is different.

Chrome blocks shared memory between the workbench and the VS Code extensions because they have different origins. They communicate through messages.

## VS Code customizations

The **Without it** columns describe the expected effect of removing each customization. [`npm run test:changes`](tests/take-away.mjs) checks a baseline and then removes one of eight changes per run. It covers patches 02 through 05, starting workers from packed files, reading packed files with `fetch`, and the `credentialless` and `clipboardRead` manifest settings.

### Settings and permissions

| Change | Without it |
|---|---|
| `cross_origin_embedder_policy` is `credentialless`, not `require-corp` | Pictures from other sites do not load, such as the icons from Open VSX |
| The `clipboardRead` permission of the Chrome extension | The Paste command does nothing |
| `webviewEndpoint` in `open-editor.ts` | VS Code can use its default Microsoft webview server |
| `extensionsGallery` in `open-editor.ts` | There is no extension gallery |

### Workbench and webview additions

These use places where VS Code can be extended. They are in `overlay/`, except the last one.

| File | Purpose | Without it |
|---|---|---|
| `chromeExtension/workbench.ts` | The entry point | - |
| `chromeExtension/agents.ts` | The [panel for coding agents](../extension/container-tools/README.md#coding-agent-sessions) at the right, and its button in the title bar | - |
| `chromeExtension/services.ts` | Reads packed files with `fetch` | In the Chrome extension, our own VS Code extensions and the themes do not load |
| `chromeExtension/services.ts` and `workerMain.ts` | Start every worker from a file | Comparing files does not work |
| `chromeExtension/services.ts` | Leaves out "(Workspace)" behind the name of the page's own workspace | It stands at the top, although nobody has opened one |
| `chromeExtension/built-in-extensions.ts` | An icon in the first place of the activity bar, defaults for choices without a setting, the title of the window, "Leave site?" only while containers run, restarting the extensions | — |
| `chromeExtension/file-bar.ts` | A line above a file, with buttons: who can read it, or that its container is stopped. The command `_editor.setFileBars` says what stands there | - |
| `chromeExtension/extensions-of-a-project.ts`, `namedByProject.ts` | Show the extensions that a dev container names in the Extensions view, also under "Recommended" | The page of a project only has their names |
| `contrib/extensions/browser/notInStore.ts` | Says above the list which extensions Open VSX does not have, if a project recommends them or somebody types a complete ID | See patch 45 |
| `chromeExtension/about-folder.ts` | What stands next to the name of a folder at the top of the explorer | See patch 18 |
| `base/common/containerPlatform.ts` | Says "Linux" to about 40 files of VS Code that work with paths, labels and terminals. `scripts/patch.mjs` has the list. Keys, menus and fonts still ask for the PC | On Windows, the workbench may use `\` in paths and treat `README` and `readme` as the same file |
| `installedExtensions/` | The wall around installed extensions. `calls.ts` and `rights.ts` say what they may do, `reach.ts` what belongs to the project, and `limits.ts` checks each message. The console says `Refused: EXTENSION: CALL: reason` for what they do not get. `keyboard.ts`: while somebody writes in a file that they do not see, their keys do not apply. `pages.ts`: which pages they open in a tab of the browser. `takesKeyboard.ts`: while somebody types, what they show does not take the keyboard | See patch 15 |
| `workbench/contrib/customEditor/common/customEditorHistory.ts` | Copies a file into Local History before a custom editor saves it, and warns once with Restore if it becomes empty | See patch 51 |
| `workbench/api/node/pageOpener.ts` | Answers `xdg-open` and `$BROWSER` of the programs that an extension starts | Their pages do not open |
| `workbench/api/common/extensionFolders.ts`, `installedExtensions/folders.ts` | The host says which folder for the data or logs of extensions is missing, and the window says why and what helps | Extensions fail with errors that nobody can place, and only a log knows why |
| `workbench/api/node/containerAddresses.ts`, `containerFiles.ts` | Tell VS Code's host for the desktop where the container has the files of an extension, and write them there | Desktop extensions have no files |
| `pre/sandboxed-resources.js` | Loads files for webviews through messages, where there is no service worker: in the Chrome extension, or when the browser forbids one | Webviews without a service worker may fail to display container files |
| `page/webview/` | The outer page of a webview | Webviews stay empty |

### VS Code patches

| Patch | Size | Without it |
|---|---|---|
| `01-build-the-extension-entry` | A few lines of the build script | Our entry point is not built |
| `02-extension-host-in-a-sandboxed-page` | About 10 lines | No VS Code extension runs, so there are no files either |
| `03-shared-memory-in-the-extension-host` | 1 line | TypeScript only sees one file at a time |
| `04-webviews-load-packed-files-directly` | 1 line | Notebooks show no output |
| `05-webview-content-in-a-sandboxed-page` | 55 lines added and 80 removed, in a copy of one page | Webviews stay empty |
| `06-tabs-and-terminals-when-extensions-restart` | About 25 lines | When the engine has started again, open views keep what they showed last, and their buttons do nothing. Terminals show a prompt that does not answer |
| `07-files-of-a-container` | About 30 lines | `file:` addresses lead to folders of the PC that somebody opens with the browser |
| `08-terminals-without-a-server` | About 80 lines | VS Code waits for its server: the panel stays empty, and neither tasks nor extensions can start a terminal |
| `09-no-chat` | About 60 lines, most of them removed | The empty editor offers a chat and files of the PC, and there is a button for Copilot in the box for commit messages |
| `10-clipboard-of-programs` | A few lines | Programs in a terminal cannot copy (OSC 52), such as `vim` and `tmux` |
| `11-sizes-of-a-new-window` | 2 lines | The side bar and the panel take more room from the code |
| `12-why-an-extension-cannot-be-installed` | About 5 lines | VS Code says that an extension is "not available in Cauldron for the Web", and not why |
| `13-what-an-extension-can-reach` | 2 lines | The question before an installation does not say what an extension can reach here |
| `14-what-a-repository-can-start` | About 10 lines | A repository's settings and tasks start programs in other projects, and use Git with the logins of the person |
| `15-installed-extensions-apart` | About 50 lines | An installed extension runs in one worker with ours, and takes their way to the engine. So does one that has the ID of a built-in one |
| `16-one-provider-for-several-schemes` | About 10 lines | A folder that is copied from a volume to a container loses its permissions and links |
| `17-window-without-installed-extensions` | About 10 lines | Cauldron's own window can get extensions with a change of the profile, offers to start the extensions that it leaves out, and loses the theme that somebody has installed |
| `18-folders-of-several-places` | 10 lines | Nobody sees which folder is a volume and which a container, closing one is called removing, and each new terminal asks for one of them |
| `19-files-that-somebody-drops` | 8 lines | A file or a folder from the PC opens in a tab, or not at all, and the list of containers never sees it |
| `20-run-a-project-without-launch-json` | 5 lines | F5 asks which debugger to use, or offers the Marketplace |
| `21-variables-of-the-first-stop` | 1 line | When a program stops for the first time, all groups of variables are closed |
| `22-an-open-list-stays-open` | 1 line | The list next to the plus sign of the terminal closes under the mouse when the menu of the panel changes |
| `30-extensions-for-the-desktop` | About 100 lines | Only extensions that are made for a browser can be installed |
| `31-webview-files-through-the-service-worker` | 1 line | On a web page, scripts that a webview adds later do not load, nor do those that a script imports |
| `32-built-in-extensions-next-to-installed-ones` | About 60 lines | An installed extension that needs Git or TypeScript does nothing, and nobody hears why |
| `33-focus-when-a-view-goes-away` | A few lines | Keys do nothing after the extensions start again, until the next click |
| `35-a-host-that-starts-late` | About 20 lines | An extension that is installed while something is being debugged sees neither the session nor the tasks that run |
| `36-extensions-from-files` | About 30 lines | "Install from VSIX" does nothing. With the other files in place, an extension from a file shows and gets what belongs to the one of the store with the same ID |
| `37-what-does-not-run-stays-in-view` | About 60 lines | An extension that does not run looks healthy in the list as soon as its message is gone |
| `38-links-that-run-commands` | About 30 lines | A link in a text of an installed extension runs any command, also those of Cauldron |
| `39-tasks-after-a-restart` | About 10 lines | After a new start of the extensions, no task runs any more, and nothing says why |
| `41-extensions-that-a-dev-container-names` | 4 lines | "Recommended" in the Extensions view stays empty for a project with a devcontainer.json |
| `42-how-much-of-an-extension-is-here` | 4 lines | "Installing" stands there for a minute, and nobody knows whether anything happens |
| `43-what-waits-for-a-project` | 4 lines | In a window without a project, the page of an installed extension says "disabled by the environment", and nobody knows what to do |
| `44-extensions-that-replace-themselves` | About 20 lines | An extension that is only a loader for another package does not do what it is for |
| `45-extensions-that-the-store-does-not-have` | 12 lines | Whoever looks for an extension by its ID that Open VSX does not have sees others, or an empty list |
| `46-a-debugger-that-registers-late` | About 50 lines | F5 right after an installation says that there is no debugger |
| `50-folders-of-extensions` | About 15 lines | Nobody hears that VS Code could not make a folder for the extensions |
| `51-keep-file-before-custom-editor-save` | About 40 lines | A custom editor that writes an empty file overwrites the previous contents without a Local History entry or warning. Keeps up to 40 MB of Timeline copies per file (files up to 64 MB, always keeping the newest copy), with a pre-save copy deadline of 1 s up to 1 MiB scaling up to 10 s at 64 MB so busy storage cannot stall a save |
| `49-no-keyboard-behind-a-question` | 5 lines | While somebody types a password, an extension that shows a view gets some of the letters |
| `50-a-dialog-waits-for-a-pause` | 2 lines | A question that opens while somebody types gets their letters, and a space answers it |
| `52-stale-webviews-during-restart` | About 25 lines | While extensions restart, clicks and keys on open views reach the old page and are lost without a word |

The patches target VS Code [1.151.1](scripts/paths.mjs).

## Editor limitations

- **Some extensions from the store**, for example one with code for a processor. The window says so before or right after the installation.
- **Browser storage in VS Code extensions.** IndexedDB and `localStorage` are blocked, and in the Chrome extension also in webviews. VS Code's own storage for extensions works.
- **Logins in Simple Browser.** Chrome loads other sites there without their cookies. Chrome blocks frames that a webview adds later as text, with `innerHTML`; those whose `src` a script sets load.
- **Webviews of installed extensions on the static site and in the Chrome extension** miss files that their scripts load later, with `import` or `fetch`, and cannot show a server of the container. These features need the webview origins supplied by the full local page server.
- **Ctrl+W, Ctrl+N and Ctrl+T** may trigger Chrome's own shortcuts in a normal tab.
- **Jupyter** starts a Jupyter server because its direct connection to the kernel requires native code. It asks to install `notebook`. Use a non-root user and a Python version with a compatible `pyzmq` package for the container's architecture.
- **SonarQube** can report Python issues and secrets while missing JavaScript issues. If the log says `Embedded plugin not found: js`, the server has no JavaScript rules.

VS Code makes two kinds of requests by itself: types from the npm registry when a TypeScript file is open, and descriptions of well-known JSON files from schemastore.org. The container tools turn both off.

## Update VS Code

1. Update the version and commit in [`scripts/paths.mjs`](scripts/paths.mjs) and the archive checksum in [`scripts/source.mjs`](scripts/source.mjs).
2. Run `npm run setup` and `npm run build`. The build stops at the first patch that does not apply.
3. Run all tests from the table above.

## Editor directories

| Folder | Contents |
|---|---|
| `web/` | The page that people open |
| `page/` | What opens VS Code in any page: `open-editor.ts`, the outer page of webviews, and the manifest for the Chrome extension |
| `overlay/` | Files that are added to VS Code's source |
| `patches/` | Changes to VS Code's source, with the reason at the top of each |
| `scripts/` | Setup and build of VS Code |
| `tests/` | Tests. `tests/extension/` has the demo container |
| `background-test/` | Windows tests of worker activity after Chrome's last window closes |
| `dist/` | `editor/` (VS Code), `web/` (the page), and `test-extension/` |

VS Code is under the MIT license, see `vscode-LICENSE.txt`.

---

[Development](../docs/development/README.md) | [Documentation](../docs/README.md) | [Cauldron overview](../README.md)
