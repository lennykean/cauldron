# Cauldron browser extension

[Documentation](../docs/README.md) / [Development](../docs/development/README.md)

The Cauldron browser extension allows the [container engine](../docs/how-it-works/engine.md) to run in the background as long as the browser is open. The side panel and the [editor](../editor/README.md) share the same containers. You can close the editor and keep watching a container's logs in the panel.

The extension and the hosted site have separate engines and storage. To move environments between them, see the [backup and restore instructions](../docs/using/saving.md#moving-work-between-installations).

The browser extension lives in [`panel/`](panel). Both the extension and the website use the same [VS Code workbench](../docs/how-it-works/workspace.md) and built-in [container tools](#container-tools-for-vs-code). To add features such as Vim to the editor, install a [VS Code extension](../docs/using/editor.md#installing-vs-code-extensions).

## Install and open the extension

Download the [extension ZIP](https://lennykean.github.io/cauldron/cauldron-extension.zip) and extract it. In a browser based on Chromium 137 or later, turn on **Developer mode** on the extensions page, choose **Load unpacked** and select the folder containing `manifest.json`. Open the [extension’s editor](../docs/installation/extension.md#open-the-editor) from the side panel.

### Test a local change

To try your own version of the browser extension, check the [build prerequisites](../docs/development/README.md) and run `tools/build.sh` from the repository root. Load the [extension](../docs/installation/extension.md#load-the-extension) from `extension/dist/chrome-mv3`. After changing the extension, run `npm run build` in `extension/`.

Reloading the extension interrupts programs and can discard recent changes from any editor tab, even after a command finishes. Save your work in every tab, choose [Suspend](../docs/using/saving.md#suspending-and-resuming) in the side panel and wait for **Suspended**. If the checkpoint fails, postpone the reload. Use the reload arrow on the extension card at `chrome://extensions` or `brave://extensions`. Select **Resume** if prompted.

### Connect to Docker Engine

For interface development, the panel and editor can use a separate Docker Engine through the [development proxy](#docker-development-proxy). To work on the web page instead, see the [editor build instructions](../editor/README.md#build-and-run-the-editor). Start the proxy in `extension/`.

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

For `npm run test:tools` and `npm run test:container-tools`, first build the web engine with `node core/scripts/build.ts web` from the repository root. Run the tests from `extension/`.

| Command | Coverage |
|---|---|
| `npm test` | Type checks, package tests and the panel suite listed in [`package.json`](package.json) |
| `npm run test:tools` | Files, programs, search patterns and Compose schema through the web engine (no Docker needed) |
| `npm run test:panel` | Opens the built extension's side panel and editor in Chrome (most cases use Docker Engine) |
| `npm run test:engine` | Uses Cauldron's engine without Docker to check background execution, recovery and Scry |

See [`extension/package.json`](package.json) for per-package suites (`test:shared`, `test:client`, `test:proxy`, `test:container-tools`, `test:git`, `test:logins`, `test:node-api`, `test:debugging`, `test:js-debug` and `screenshots`).

- The tests allow extra time, but a busy computer can still cause timeouts.
- By default the first run downloads Chrome for Testing (about 200 MB) into `.cache/chrome` in the main checkout. Worktrees share that download. The tests run Chrome without a window and with a temporary profile.
- Set `CAULDRON_CHROME` to use another browser. On macOS, the Brave executable is `/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`. [`tools/profile.ts`](../tools/profile.ts) supplies Brave's Shields lists.
- With `CAULDRON_MIRROR` unset, `npm run test:engine` pulls images from Docker Hub. To use a mirror, set `CAULDRON_MIRROR` to `host:port` in the shell that runs the test. The [local test server](test-support/docker-hub.ts) needs a mirror that accepts anonymous pulls over plain HTTP. On macOS, `tools/env.sh` sets `CAULDRON_MIRROR=127.0.0.1:5001` for the project's Docker VM. On Linux, set it yourself to use a mirror.
- Keep the ordinary Docker Hub image names in the test. The test server routes those requests to the mirror. Inside Cauldron, `127.0.0.1` refers to local container services.
- Test containers have the label `cauldron.dev=true` and a name that starts with `cauldron-ext-test-` and a random number. The tests only remove what has both.
- **Use a disposable Docker engine.** The tests leave `alpine:3.20.5` in place and pull and remove `busybox:1.36.1-musl` and `nginx:1.27.5-alpine-slim`. An existing tag normally stops the pull test. If an interrupted run left a matching marker in `extension/.cache`, the next run can remove the image currently carrying that tag.
- To "stop" Docker, the tests cut a relay between the proxy and Docker. Docker itself keeps running.
- The panel's tests also pass with our own engine in Docker's place. On a busy PC that is much faster than a Docker in a virtual machine. Start it with `node ../core/web/daemon.ts --socket /tmp/wci.sock`, and set `DOCKER_HOST=unix:///tmp/wci.sock` for the tests.

## Extension packages

This directory contains two kinds of extensions. The browser extension keeps the engine running and adds a side panel to the browser. The VS Code extensions add editor features on both the website and the browser extension.

[`panel/wxt.config.ts`](panel/wxt.config.ts) packages the [browser side panel](#browser-side-panel), editor and [offscreen engine](#offscreen-engine-connections). [`build.ts`](build.ts) bundles VS Code integrations for both the website and the extension.

| Area | Packages |
|---|---|
| Browser extension | [`panel`](panel) (side panel, editor, offscreen engine), [`shared`](shared), [`api-client`](api-client), [`dev-proxy`](dev-proxy) |
| Workbench & container tools | [`container-tools`](container-tools/README.md), [`git`](git/README.md), [`logins`](logins/README.md), [`agents`](agents), [`from-desktop`](from-desktop/README.md) |
| Languages & debugging | [`languages`](languages/README.md), [`typescript`](typescript/README.md), [`debugging`](debugging/README.md), [`js-debug`](js-debug/README.md) |
| Desktop extension host support | [`node-api`](node-api/README.md), [`node-worker`](node-worker/README.md), [`sync-files`](sync-files/README.md), [`extension-packs`](extension-packs/README.md) |
| Test helpers | `test-support`, `scripts` |

## Docker API client

The panel and the editor use [`DockerClient`](api-client/src/client.ts) to list containers, run images and follow logs. This example uses the development proxy. Cauldron's container engine accepts the same [API messages](../docs/docker-api.md#messages) over a message port.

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

For development, the panel can manage containers in Docker Engine on your computer. The [development proxy](../docs/docker-api.md#development-proxy) receives requests from the panel and filters them before forwarding them to Docker Engine.

| Rule | How |
|---|---|
| Listens on 127.0.0.1 only | The address is fixed in the code |
| New token each time, required for every request | 256 random bits, checked before anything else |
| Checks endpoints, including statistics, processes, image search and image history | The route table in [`rules.ts`](dev-proxy/src/rules.ts) lists the accepted paths and parameters |
| Adds the label to everything it creates | Also to volumes that Docker would create on its own: named ones in `Binds` and `Mounts`, and anonymous ones |
| Only shows and changes what has the label | It looks up every name among the labelled objects first, and only passes on the full id. This also covers lists, events, counts and error messages |
| Checks [container, network and volume options](#development-proxy-options) | [`options.ts`](dev-proxy/src/options.ts) lists the allowed fields. The proxy rejects unsupported settings by name and skips fields it treats as unset |

The proxy never passes on what a client sent. It writes a new request with only the allowed options, because Docker ignores upper and lower case in names and would accept `privileged` too.

### Proxy defaults and refusals

- Images: the proxy shows all of them, because they have no label.
- For published ports, the proxy rejects any explicit host address except `127.0.0.1`. If `HostIp` is empty or omitted, the proxy supplies `127.0.0.1` and returns a warning.
- Pulling without a tag: refused, because Docker would then pull every tag of the image. The client adds `latest`, as the `docker` command does.
- Removing a container with its volumes: refused if one of its anonymous volumes does not have the label.
- Docker is not running: status 502 and Docker's usual message.

## Container tools for VS Code

The built-in `cauldron.container-tools` extension adds the Containers sidebar, [terminals](#terminals) and access to files in containers and volumes. It connects the [views](../desktop) to the engine and exposes an [API for other VS Code extensions](container-tools/README.md). It runs in a sandboxed frame and communicates with the engine over a port supplied by the workbench.

[`container-tools/build.ts`](container-tools/build.ts) bundles the extension with the views. [`container-tools/page.ts`](container-tools/page.ts) opens the editor with it. Its `src/` and `terminals/` directories implement the sidebar views and [view host](#container-view-host), container/volume file provider and search (`file:`, `container://`, `volume:/` workspaces for [container and environment workspaces](../editor/README.md#container-and-environment-workspaces)), [terminals](#terminals), [Compose validation and actions](#compose-files) and the [container tools API](container-tools/README.md).

### Terminals

- In a dev environment, **New Terminal** opens a shell in the environment folder. In other containers, the shell starts in the working directory. With no container open, **New Terminal** opens the bundled terminal.
- The arrow next to the plus sign lists other running containers and the bundled terminal.
- The bundled terminal includes `cauldron` and `docker`. Each shell runs in a container from the [bundled `cauldron/terminal` image](../cli/terminal/README.md). Containers take the first available name (`cauldron-terminal`, `cauldron-terminal-2` and so on) and carry the label `cauldron.terminal`. Closing the terminal or exiting the shell removes its container.
- **Working directory.** A fresh bundled terminal starts in `/root` by default. Volumes open in Explorer appear under `/volumes/NAME`. The shell starts in the first open volume folder, so `cauldron compose up` can find its source files. Open a new terminal to mount volumes added later.
- Before closing the editor tab, finish jobs in shells opened in other containers. Such a shell uses [`execIn`](container-tools/terminals/programs.ts) without a persistent session ID. Closing the tab can send it `SIGHUP` and end its work even while the container keeps running.
- Reconnecting is possible for the bundled terminal and the [default dev environment shell](container-tools/terminals/project-shell.ts) while their sessions and the engine stay active. Browser locks identify sessions in use. The browser extension runs the engine offscreen. On the web, closing the [tab that owns the engine](../editor/README.md#engine-ownership-across-tabs) interrupts programs in every connected tab.
- When connected to Docker Engine, **New Terminal** asks you to choose a container because the bundled terminal image comes with Cauldron.

### Compose files

When you edit a Compose file, the editor can show errors before you save and let you start the services next to the file. The same engine reads the configuration for the editor and `cauldron compose`. A connection to Docker Engine supports suggestions only because it lacks [Cauldron's Compose API](../docs/docker-api.md#compose-projects).

- **Validation.** The editor passes unsaved text to the engine and shows Docker Compose errors where they occur. **Quick Fix** can correct a recognized misspelling.
- **Controls.** Use the buttons above `services:` to start or stop the Compose services. **Remove…** runs `compose down`, which removes the service containers and unused networks. The source files and volumes stay. Removing the [entire environment](../docs/using/compose.md#stop-or-remove-services) is a separate action. The buttons above an individual service open its logs, page or terminal. Explorer offers the same commands. Controls update after terminal commands such as `cauldron compose down`.
- **Start** saves the files and opens Preview beside them for the first published web port. Preview shows startup progress until the app responds.
- **Which files belong together.** The engine groups the folder’s Compose file, overrides and included files into a Compose project. The editor initially checks other files as separate Compose projects. If validation fails, it tries combining the file with the default configuration because an override such as `compose.prod.yaml` may contain only the differences.
- Suggestions include names in the file, known images and keys and values from the [Compose specification](https://github.com/compose-spec/compose-spec). `core/crates/compose/schema/update.py` updates the specification for the engine and editor.

### Container view host

Opening **Logs** twice for the same container takes you back to the existing tab. The editor's view host manages those tabs and their connections to the engine. [`desktop/`](../desktop/README.md) builds each view as a page. `desktop/src/protocol.ts` defines how the page talks to its host.

- **Opening a tab.** `ViewHost.open` selects an existing tab or creates one. After a reload VS Code can defer loading a tab until you select it. If the extension cannot activate that tab, it opens a replacement.
- **Talking to the engine.** Each page has its own channel. Closing it cancels its requests. The `kinds` table specifies which views keep running while hidden.
- **Restoring a view.** VS Code saves titles and any state the view requests in workspace storage.
- **Loading content.** The content policy allows the view's own scripts and styles and blocks network requests. Only Preview can embed other pages, limited to this installation's previews and ports on this computer.

## Browser side panel

The [side panel](panel/src/components/App.tsx) lets you check on containers while the editor is closed. You can watch logs, run an image, start or stop a container, or remove one.

- After each of Docker's events, the panel asks for the whole list again. When it loses the connection, it hides the list, because the list may be wrong. It connects again on its own.
- **Suspend** keeps the **Run Image** draft in the open panel. Closing the panel discards the draft.
- It shows the state without "5 minutes ago", because that text would soon be wrong.
- **Stop** asks for confirmation when programs run in terminals, files are unsaved or an editor does not respond. **Remove** always asks and keeps mounted volumes. A state change or restart closes the confirmation.
- **Save and Stop** and **Save and Remove** wait for the editors to confirm the save. Removing the container still deletes files outside mounts.
- **Run Image** requests `127.0.0.1` unless you enter another IPv4 address in **Ports**. With Cauldron's container engine, [cauldron-bridge](../docs/docker-api.md#published-ports) ignores the requested address and accepts connections only on localhost. The [development proxy](#proxy-defaults-and-refusals) rejects other addresses.
- Colors follow VS Code's "Light Modern" and "Dark Modern". Borders of fields and the red in the light theme are stronger, for better contrast.

## Docker integration and panel tests

1. Docker can send a `start` event before published ports appear in the container list. The [store](shared/src/store.ts) checks again after 0.1, 0.5 and 2 seconds.
2. The events of networks and volumes have no labels. The proxy looks the labels up, and remembers them for `destroy`.
3. A Windows named pipe cannot be closed in one direction. With Node's `end()`, all output after the end of the input is lost. An empty message means "end", but Docker overlooks it while it still has unread data. The proxy therefore repeats it. See `endNamedPipe` in `dev-proxy/src/docker.ts`.
4. Panel tests use Chrome's own window size and pixel density to capture the side panel at its actual scale.

## Development proxy options

Cauldron's [container engine](../docs/docker-api.md#creating-a-container) supports `ulimits`, `read_only`, `cap_drop`, `group_add` and `no-new-privileges` in `security_opt`. It warns about unsupported security profiles and log drivers selected in `logging`. The development proxy rejects nonempty `Ulimits`, `ReadonlyRootfs`, `CapDrop`, `GroupAdd`, `SecurityOpt` and `LogConfig` settings.

- The proxy forwards `Memory`, `MemoryReservation`, `MemorySwap`, `NanoCpus`, `CpuShares`, `CpuPeriod` and `CpuQuota`. Cauldron's engine warns about `MemorySwap` because it has no swap.
- For network and volume creation, the proxy accepts the default network driver or `bridge` and the `local` volume driver. It rejects custom driver options.

## Extension limits and test coverage

- With a real Docker, the files of volumes cannot be opened.
- Preview in the extension requires [cauldron-bridge](../docs/installation/bridge.md) to open the container's published port on this computer.
- Webviews of installed extensions need the full local page server to load scripts dynamically and show container servers. The browser extension's sandboxed pages cannot register a service worker.
- Quitting the browser ends the running engine. To save a checkpoint first, select **Suspend** in the panel and wait for **Suspended**.
- Extension pages and containers share a process. If it crashes, for example because the computer runs out of memory, Chrome disables the extension. Reload it at `chrome://extensions` to reopen its pages.
- Opening or reopening **Logs** fetches the last 1,000 lines. As new output arrives, the panel keeps up to 5,000 complete lines and strips colors.

## Credits

The icons are [Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

---

[Development](../docs/development/README.md) | [Documentation](../docs/README.md) | [Cauldron overview](../README.md)
