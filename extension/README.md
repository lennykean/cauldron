# Cauldron Chrome extension

[Documentation](../docs/README.md) / [Development](../docs/development/README.md)

The Cauldron Chrome extension keeps the [container engine](../docs/how-it-works/engine.md) running in the background while Chrome is open. Start a container from **Run Image** in the side panel, then select **Open Editor**. The [editor](../editor/README.md) shows the same container. Finish any jobs in [shells opened in other containers](#terminals) before closing the editor tab. You can still follow the container's logs in the panel.

Quitting Chrome ends the running engine. The extension and the Cauldron website keep separate files and containers. To return to work started on the site, open its original address in the same browser profile.

To move projects to the extension, [download a backup](../docs/using/saving.md#downloading-a-backup) and copy personal files from Cauldron Home separately. Keep the originals. Read the [restore instructions](../docs/using/saving.md#restoring-a-backup) before replacing the extension's data. Sign in again in the extension. Even with a password, saved logins still need the original browser key.

The Chrome extension lives in [`panel/`](panel). Both the extension and the website use the same [VS Code workbench](../docs/how-it-works/workspace.md) and built-in [container tools](#container-tools-for-vs-code). To add features such as Vim to the editor, [install a VS Code extension](../docs/using/editor.md#installing-vs-code-extensions).

## Install and open the extension

The extension requires Chromium 137 or later. To get the ZIP from the web page, use **Cauldron Settings** > **Environment** > **Download ZIP**. The [installation guide](../docs/installation/extension.md) covers extraction and **Load unpacked** in Chrome or Brave. The [side panel screenshot](../docs/installation/extension.md#open-the-editor) shows where to select **Open Editor**.

For a local build, check the [build prerequisites](../docs/development/README.md) and run `tools/build.sh` from the repository root. [Load the extension](../docs/installation/extension.md#load-the-extension) from `extension/dist/chrome-mv3`. After changing the extension, run `npm run build` in `extension/`.

Reloading the extension interrupts programs and can discard recent changes from any editor tab, even after a command finishes. [Save your work](../docs/using/saving.md) in every tab, choose [**Suspend**](../docs/using/saving.md#suspending-and-resuming) in the side panel and wait for **Suspended**. If the checkpoint fails, postpone the reload. Use the reload arrow on the extension card at `chrome://extensions` or `brave://extensions`. Select **Resume** if prompted.

### Connect to Docker Engine

For interface development, the panel and editor can use a separate Docker Engine through the [development proxy](#docker-development-proxy). To work on the web page instead, see [Build and run the editor](../editor/README.md#build-and-run-the-editor). Start the proxy in `extension/`.

```sh
npm run proxy
```

In the panel, select **Open Editor**. Append `#` and the address printed by the proxy to the URL of that tab. The result looks like `chrome-extension://…/editor.html#http://127.0.0.1:23750/#…`. The panel and the editor show the containers available through the proxy until you run the command **Work Without Docker** in the editor.

The proxy creates a new access token each time it starts. After a restart, both ask for the new address.

To use the `docker` command through the proxy, put the following `config.json` in a separate folder. Set `DOCKER_CONFIG` to that folder and `DOCKER_HOST` to `tcp://127.0.0.1:23750`.

```json
{ "HttpHeaders": { "Authorization": "Bearer <token>" } }
```

## Test the extension

For `npm run test:tools` and `npm run test:container-tools`, first build the web engine with `node core/scripts/build.ts web` from the repository root. Run the test commands below in `extension/`.

| Command | Coverage |
|---|---|
| `npm test` | Type checks, package tests and the panel suite listed in [package.json](package.json) |
| `npm run test:shared` | What the panel and the editor have in common, without Docker |
| `npm run test:client` | The client against a real Docker, once through the proxy and once through a `MessagePort` |
| `npm run test:proxy` | Every safety rule of the proxy |
| `npm run test:container-tools` | Files in a real container, and through the engine |
| `npm run test:tools` | Files and programs through the web engine, search patterns and Compose schema. Runs without Docker |
| `npm run test:git` | [Git](git), with VS Code's own tests |
| `npm run test:logins` | What people read and can answer when a program [needs a login](logins) |
| `npm run test:node-api` | [Node.js modules for VS Code extensions](node-api), compared with Node |
| `npm run test:debugging` | [Debugging](debugging): Python programs in a container, and what F5 offers. It needs the engine and the machine, and no Docker |
| `npm run test:js-debug` | [js-debug](js-debug) with JavaScript programs in a container, using the same setup |
| `npm run test:panel` | The built extension in Chrome: the real side panel, and the editor page. Most of it needs a Docker |
| `npm run test:engine` | Uses Cauldron's engine without Docker. Checks that output continues with the panel and editor closed, that a stopped container can restart after engine failure, and that containers can fetch and clone through Scry |
| `npm run screenshots` | [Captures the side panel](scripts/screenshots.ts) in light and dark themes through the Docker development proxy. Saves the images locally in `screenshots/` |

- The tests allow extra time, but a busy computer can still cause timeouts.
- The first run downloads Chrome for Testing into the project's `.cache` (about 200 MB). It runs without a window and with a temporary profile.
- Set `CAULDRON_CHROME` to use another browser. On macOS, the Brave executable is `/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`. [`tools/profile.ts`](../tools/profile.ts) supplies Brave's Shields lists.
- With `CAULDRON_MIRROR`, which `tools/env.sh` sets, `npm run test:engine` needs no internet: [a stand-in for Docker Hub](test-support/docker-hub.ts) gives Chrome what the mirror has. The tests name images as people do. A name with `127.0.0.1` would not lead to the mirror, because in the browser it stands for what containers publish.
- Test containers have the label `cauldron.dev=true` and a name that starts with `cauldron-ext-test-` and a random number. The tests only remove what has both.
- **Use a disposable Docker engine.** The tests leave `alpine:3.20.5` in place and pull and remove `busybox:1.36.1-musl` and `nginx:1.27.5-alpine-slim`. An existing tag normally stops the pull test. If an interrupted run left a matching marker in `extension/.cache`, the next run can remove the image currently carrying that tag.
- To "stop" Docker, the tests cut a relay between the proxy and Docker. Docker itself keeps running.
- **The panel's tests also pass with our own engine in Docker's place.** On a busy PC that is much faster than a Docker in a virtual machine. Start it with `node ../core/web/daemon.ts --socket /tmp/wci.sock`, and set `DOCKER_HOST=unix:///tmp/wci.sock` for the tests.

## Extension packages

[`panel/wxt.config.ts`](panel/wxt.config.ts) packages the [Chrome side panel](#chrome-side-panel), editor and [offscreen engine](#offscreen-engine-connections). [`build.ts`](build.ts) bundles VS Code integrations for both the website and the extension.

| Folder | Role |
|---|---|
| `api-client` | [Docker API client](#docker-api-client) for browsers and Node.js |
| `dev-proxy` | [Connects to Docker Engine](#connect-to-docker-engine) for development using the [supported API](../docs/docker-api.md) |
| `shared` | What the panel and the editor have in common: the list of everything that follows Docker's events, and how to run an image |
| `container-tools` | [Container tools for VS Code](#container-tools-for-vs-code), built into the editor |
| `git` | [VS Code's Git extension](git), built for the page. `git` runs in the open container |
| `logins` | [Project login and access prompts](logins) |
| `agents` | Connects [coding agents](../docs/automation/agents.md) to the editor through the [agent panel](container-tools/README.md#coding-agent-sessions) |
| `languages` | [Python and Go language servers](languages/README.md) in project containers |
| `typescript` | [TypeScript and JavaScript support](typescript/README.md) in the browser |
| `node-api` | [Node.js modules](node-api) for bundled VS Code extensions that use container files or programs |
| `node-worker` | [Browser workers for Node.js programs](node-worker/README.md) such as the TypeScript server |
| `sync-files` | [Synchronous file access](sync-files/README.md) for workers |
| `extension-packs` | [VSIX archives](extension-packs/README.md) and installation files for the [VS Code extension host](../docs/how-it-works/workspace.md#vs-code-extension-host) |
| `from-desktop` | [VS Code's desktop extensions](from-desktop) for npm and other tasks missing from the web version |
| `js-debug` | [VS Code's debugger for JavaScript and TypeScript](js-debug), built for the page |
| `debugging` | [Python debugging and automatic attachment](debugging), including F5 behavior in projects without a `launch.json` |
| `panel` | The Chrome extension: WXT, React and TypeScript. It has the side panel, the page with the editor, and the offscreen page with the engine |
| `test-support` | Shared by the tests: direct access to Docker, Chrome, and the relay |
| `scripts` | The screenshots |

## Docker API client

The panel and the editor use [`DockerClient`](api-client/src/client.ts) to list containers, run images and follow logs. This example uses the development proxy. The in-browser engine accepts the same [API messages](../docs/docker-api.md#messages) over a message port.

```ts
const docker = new DockerClient(new WebSocketConnection('http://127.0.0.1:23750', token));

const { Id } = await docker.containers.create({ name: 'web', Image: 'nginx:alpine' });
await docker.containers.start(Id);
for await (const { stream, data } of await docker.containers.logs(Id, { follow: true })) { … }

const { output, input } = await docker.exec.start(execId, { tty: true });
```

- The client types describe the [endpoints and options](../docs/docker-api.md#endpoints) that wci supports.
- Streams are normal web streams. Cancel the stream or abort the `signal` to stop it.
- A method that streams resolves when Docker has accepted the request. From then on, no event is missed.
- `ApiError` means that Docker refused something. `ConnectionError` means that nothing answered.

A connection has a single method. It resolves when the status and headers arrive. The body is a stream.

```ts
interface Connection {
  request(request: ApiRequest): Promise<ApiResponse>;
}
```

### Message transport

The panel and the editor do not use HTTP. They send [Docker API messages](../docs/docker-api.md#messages) over a `MessagePort` to the engine. With a real Docker, the same messages go over one WebSocket, at `/cauldron/v1/channel` on the proxy.

- `serveMessages(channel, connection)` answers them, with any `Connection`. The proxy uses it, and so does the host for views.
- On a WebSocket, the token travels as a protocol name (`token.<token>`), because a browser cannot add headers to a WebSocket.
- With HTTP, two logs, two pulls and the events would almost use up the six requests that Chrome allows to one address.

### Offscreen engine connections

The extension keeps the engine in an [offscreen page](panel/src/entrypoints/offscreen/main.ts) so closing the editor or the panel leaves containers running. Only one engine can own the stored data at a time.

1. The [service worker](panel/src/entrypoints/background.ts) coordinates startup and handles web requests from [Scry](../scry/README.md). On opening the panel or editor, [`background-controller.ts`](panel/src/background-controller.ts) checks for a running engine or saved checkpoint. With **Resume on startup** enabled, the extension can resume a matching checkpoint when the browser starts.
2. The offscreen page starts the engine when requested and accepts connections from the [editor tab](panel/src/entrypoints/editor/main.ts) and [side panel](panel/src/entrypoints/sidepanel/main.tsx).
3. Each client gets a `MessagePort` through the shared worker. The extension uses the same [connection code](../editor/web/engine.ts) as [web tabs](../editor/README.md#engine-ownership-across-tabs).

[The engine test](panel/test/engine.test.ts) starts an Alpine container that prints the time every second. It closes the panel and editor, reopens the panel and checks the log for timestamps from the interval when both were closed.

## Docker development proxy

The [development proxy](../docs/docker-api.md#development-proxy) filters requests before sending them to Docker Engine.

| Rule | How |
|---|---|
| Listens on 127.0.0.1 only | The address is fixed in the code |
| New token each time, required for every request | 256 random bits, checked before anything else |
| Checks endpoints, including statistics, processes, image search and image history | The route table in [`rules.ts`](dev-proxy/src/rules.ts) lists the accepted paths and parameters |
| Adds the label to everything it creates | Also to volumes that Docker would create on its own: named ones in `Binds` and `Mounts`, and anonymous ones |
| Only shows and changes what has the label | It looks up every name among the labelled objects first, and only passes on the full id. This also covers lists, events, counts and error messages |
| Checks [container, network and volume options](#development-proxy-options) | [`options.ts`](dev-proxy/src/options.ts) lists the allowed fields. The proxy rejects unsupported settings by name and skips fields it treats as unset |

The proxy never passes on what a client sent. It writes a new request with only the allowed options, because Docker ignores upper and lower case in names and would accept `privileged` too.

<a id="proxy-rules-for-unspecified-cases"></a>

### Proxy defaults and refusals

- **Images:** the proxy shows all of them, because they have no label.
- For **published ports**, the proxy rejects any explicit host address except `127.0.0.1`. If `HostIp` is empty or omitted, the proxy supplies `127.0.0.1` and returns a warning.
- **Pulling without a tag:** refused, because Docker would then pull every tag of the image. The client adds `latest`, as the `docker` command does.
- **Removing a container with its volumes:** refused if one of its anonymous volumes does not have the label.
- **Docker is not running:** status 502 and Docker's usual message.

## Container tools for VS Code

The built-in `cauldron.container-tools` extension adds the **Containers** sidebar, [terminals](#terminals) and access to files in containers and volumes. It connects the [views](../desktop) to the engine and exposes an [API for other VS Code extensions](container-tools/README.md). It runs in a sandboxed frame and communicates with the engine over a port supplied by the workbench.

[`container-tools/build.ts`](container-tools/build.ts) bundles the extension with the views. [`container-tools/page.ts`](container-tools/page.ts) opens the editor with it.

| File in `src/` | What it does |
|---|---|
| `extension.ts` | The start. Shows all containers if there is no tab and no folder |
| `views.ts` | The lists of containers, images, volumes and networks |
| `commands.ts` | All commands. `cauldron.show` opens any view, and most others open one too |
| `view-host.ts` | Shows the views from `desktop/` in tabs and in the panel |
| `actions.ts` | What a view may ask the editor for: a tab, a terminal, files, the clipboard |
| `files.ts`, `fs-provider.ts` | Files of containers and volumes. The engine supports [file requests](../docs/docker-api.md#files). A real Docker has none, so they go through `exec` there: only in a container that runs and has a shell |
| `search.ts`, `glob.ts` | The search for files and text in containers and volumes. It reads up to 16 folders or files at a time, and lists them once while somebody types a name |
| `changes.ts` | Watches folders, so that the explorer and Git see what programs change |
| `folders.ts` | Their addresses: `file:` for the container that the window works in, `container://ID/path` and `volume:/NAME/path`. Adds folders to Explorer in [container and project workspaces](../editor#container-and-project-workspaces) |
| `environment.ts`, `programs.ts` | The container that the window works in, and programs in it. Other extensions use the [container tools API](container-tools/README.md) |
| `places.ts` | The list of all places where a window can be |
| [`../terminals/index.ts`](container-tools/terminals/index.ts) | Terminal sessions and the list of profiles next to the plus sign |
| [`../terminals/programs.ts`](container-tools/terminals/programs.ts) | A new shell through `exec` or the main program of a container |
| [`../terminals/own.ts`](container-tools/terminals/own.ts) | The container for the [bundled terminal](#terminals) |
| `compose.ts` | [Compose files](#compose-files): what is wrong with them, and the buttons above the services |
| `compose-words.ts`, `compose-schema.ts` | Suggestions and explanations in Compose files |

### Terminals

- In a dev environment, **New Terminal** opens a shell in the project folder. In other containers, the shell starts in the working directory. With no container open, **New Terminal** opens the bundled terminal.
- **The arrow next to the plus sign** lists other running containers and the bundled terminal.
- **The bundled terminal** includes `cauldron` and `docker`. Each shell runs in a container from the [bundled `cauldron/terminal` image](../cli/terminal/README.md). Containers take the first available name (`cauldron-terminal`, `cauldron-terminal-2` and so on) and carry the label `cauldron.terminal`. Closing the terminal or exiting the shell removes its container.
- **Working directory.** A fresh bundled terminal starts in `/root` by default. Volumes open in Explorer appear under `/volumes/NAME`. The shell starts in the first open volume folder, so `cauldron compose up` can find its project files. Open a new terminal to mount volumes added later.
- **Before closing the editor tab**, finish jobs in shells opened in other containers. Such a shell uses [`execIn`](container-tools/terminals/programs.ts) without a persistent session ID. Closing the tab can send it `SIGHUP` and end its work even while the container keeps running.
- **Reconnecting** is possible for the bundled terminal and the [default dev environment shell](container-tools/terminals/project-shell.ts) while their sessions and the engine stay active. Browser locks identify sessions in use. The Chrome extension runs the engine offscreen. On the web, closing the [tab that owns the engine](../editor/README.md#engine-ownership-across-tabs) interrupts programs in every connected tab.
- **With a real Docker,** "New Terminal" asks for a container, because Docker does not have the image.

### Compose files

The engine reads the files, so the editor and `cauldron compose` always agree. Docker Engine lacks the [Compose project API](../docs/docker-api.md#compose-projects), so only suggestions work there.

- **What is wrong** appears at its place while somebody types, in the words of Docker Compose. The engine gets the texts of the editor, saved or not. If it knows a word that is meant, "Quick Fix" puts it there.
- **Buttons** above `services:` start, stop and remove the project, and the ones above a service show its logs, its page and a terminal. They follow what happens elsewhere, for example after `cauldron compose down` in a terminal. The commands are also in the explorer's menu.
- **Start** saves the files, and shows the first published port that can have a page next to the file. Until the app answers, the preview shows how far the project is.
- **Which project a file belongs to:** the one of its folder, if the engine reads the file for it, such as `compose.override.yaml` and included files. Any other file is a project of its own. If that has errors, the editor tries it together with the one of the folder, because files such as `compose.prod.yaml` often only have the differences.
- **Suggestions** are the keys and values from the [Compose specification](https://github.com/compose-spec/compose-spec), known images, and names from the file. `core/crates/compose/schema/update.py` brings a newer specification for the engine and the editor.

### Container view host

`desktop/` builds each view as a page. `desktop/src/protocol.ts` defines the messages between the view and its host.

- **One tab for each thing.** `ViewHost.open` goes to the tab of this container, or opens one.
- **The engine.** Every page gets a channel of its own. When the page ends, its requests end too, so a hidden view costs nothing. The table `kinds` says which views go on while another tab covers them.
- **Memory.** Titles and what a view has asked to remember are in VS Code's storage for the workspace, so tabs come back after a reload.
- **Nothing else.** The content policy allows the view's own script and styles, and no requests. Only the preview can show other pages in a frame: the previews of this page, and ports of this PC.

After a reload, VS Code starts the page of a tab only when somebody looks at it, and an extension cannot go to such a tab. `ViewHost.open` then puts a new tab in its place.

## Chrome side panel

[The panel](panel/src/components/App.tsx) lists containers and shows their logs. You can run an image, start or stop a container, or remove one.

- After each of Docker's events, the panel asks for the whole list again. When it loses the connection, it hides the list, because the list may be wrong. It connects again on its own.
- **Suspend** keeps the **Run Image** draft in the open panel. Closing the panel discards the draft.
- It shows the state without "5 minutes ago", because that text would soon be wrong.
- **Stop** asks for confirmation when programs run in terminals, files are unsaved or an editor does not respond. **Remove** always asks and keeps mounted volumes. A state change or restart closes the confirmation.
- **Save and Stop** and **Save and Remove** wait for the editors to confirm the save. Removing the container still deletes files outside mounts.
- **Run Image** requests `127.0.0.1` unless you enter another IPv4 address in **Ports**. With Cauldron's browser engine, [cauldron-bridge](../docs/docker-api.md#published-ports) ignores the requested address and accepts connections only on localhost. The [development proxy](#proxy-defaults-and-refusals) rejects other addresses.
- Colors follow VS Code's "Light Modern" and "Dark Modern". Borders of fields and the red in the light theme are stronger, for better contrast.

## Docker integration and panel tests

1. Docker can send a `start` event before published ports appear in the container list. The [store](shared/src/store.ts) checks again after 0.1, 0.5 and 2 seconds.
2. **The events of networks and volumes have no labels.** The proxy looks the labels up, and remembers them for `destroy`.
3. **A Windows named pipe cannot be closed in one direction.** With Node's `end()`, all output after the end of the input is lost. An empty message means "end", but Docker overlooks it while it still has unread data. The proxy therefore repeats it. See `endNamedPipe` in `dev-proxy/src/docker.ts`.
4. Panel tests use Chrome's own window size and pixel density to capture the side panel at its actual scale.

<a id="unresolved-options-in-docsdocker-apimd"></a>

## Development proxy options

The [browser engine](../docs/docker-api.md#creating-a-container) supports `ulimits`, `read_only`, `cap_drop`, `group_add` and `no-new-privileges` in `security_opt`. It warns about unsupported security profiles and log drivers selected in `logging`. The development proxy rejects nonempty `Ulimits`, `ReadonlyRootfs`, `CapDrop`, `GroupAdd`, `SecurityOpt` and `LogConfig` settings.

- The proxy forwards `Memory`, `MemoryReservation`, `MemorySwap`, `NanoCpus`, `CpuShares`, `CpuPeriod` and `CpuQuota`. The browser engine warns about `MemorySwap` because it has no swap.
- For network and volume creation, the proxy accepts the default network driver or `bridge` and the `local` volume driver. It rejects custom driver options.

## Extension limits and test coverage

- With a real Docker, the files of volumes cannot be opened.
- **Preview** in the extension requires [cauldron-bridge](../docs/installation/bridge.md) to open the container's published port on this computer.
- Webviews of installed extensions need the full local page server to load scripts dynamically and show container servers. The Chrome extension's sandboxed pages cannot register a service worker.
- Quitting the browser ends the running engine. To save a checkpoint first, select **Suspend** in the panel and wait for **Suspended**.
- All pages of the extension share one process with the containers. If it dies, for example because the PC has no memory left, Chrome turns the extension off, and blocks its pages until somebody reloads it at `chrome://extensions`.
- Opening or reopening **Logs** fetches the last 1,000 lines. As new output arrives, the panel keeps up to 5,000 complete lines and strips colors.

## Credits

The icons are [Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

---

[Development](../docs/development/README.md) | [Documentation](../docs/README.md) | [Cauldron overview](../README.md)
