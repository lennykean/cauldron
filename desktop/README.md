# Container views for VS Code

The [Cauldron editor](../docs/how-it-works/workspace.md) uses this package to show containers, environments, images, volumes, networks, Preview and cauldron-bridge alongside your code. Each view runs in a webview, a page inside VS Code. The built-in [container tools](../extension/README.md#container-view-host) open the views and connect them to the same engine as the terminal.

For example, select **Logs** on a running container in **Containers**. The [row](src/views/containers/container-row.tsx) asks the editor to open that container's log tab. The tab reads output from the engine. **Terminal** on the same row asks the editor to open a shell in that container.

To inspect the connections between services, use [Live Network](#live-network-map). To open an app from a linked port, see [Preview by installation](../docs/using/networking.md#open-preview).

## Development commands

The standalone workbench runs these views without VS Code for testing and screenshots. Its default [simulation](#machine-simulation) uses fresh data on each load. It can also simulate a history for Rewind, which is hidden when the engine lacks the [saved state API](../docs/docker-api.md#saved-states-and-recovery).

Check the [build requirements](../docs/development/README.md#build-requirements). For the simulation, build the engine with `node scripts/build.ts web` in `core/`. To run containers, start the [container engine](#run-the-container-engine-in-nodejs) in Node.js on your computer. Run these commands from `desktop/`.

| Command | What it does |
|---|---|
| `npm run dev` | Serves the workbench. Open `http://cauldron.localhost:5173` so previews can use subdomains |
| `node scripts/real-machine.ts` | Starts Cauldron's engine and container runtime in Node.js and prints a URL for the separately running workbench |
| `node build.ts <folder>` | Writes `views.js` and `views.css` for the container tools |
| `npm run unit` | Runs unit tests, including engine tests with a simulated machine |
| `npm run e2e` | Tests each view in Chrome with a separate engine per test |
| `npm test` | Checks types and runs both test suites |
| `npm run screenshots` | Captures workbench views with simulated services in `screenshots/`. Append `-- live-network logs` to capture those two views |

### Run the container engine in Node.js

The [runtime script](scripts/real-machine.ts) needs the kernel, emulator, image store and engine from the full build.

1. Run `tools/build.sh` from the repository root.
2. Run `npm run dev` in `desktop/` and leave the workbench server running.
3. In another shell in `desktop/`, run `node scripts/real-machine.ts`.
4. Open the printed URL. It includes the connection token, so keep it private. If the workbench uses a different port, pass its base URL with `--views` when starting the script.

### Workbench URL options

| Part | Meaning |
|---|---|
| `#container/{"container":"stack-db-1"}` | Opens the container view with the specified parameters. See [view parameters](src/protocol.ts) |
| `?run=stack` | Default simulation. nginx publishes port 8081. An Alpine client pings the PostgreSQL container on a second network |
| `?run=http` | nginx on port 8080. Use `?run=stack,http` for both ports |
| `?run=none` | Preloaded images without containers. Use `?run=` for an empty engine |
| `?story` | Simulated history for testing Rewind |
| `?theme=light-2026` | Selects a [VS Code theme](themes) |
| `?docker=` | Accepts the encoded engine address from the Node.js script or the [development proxy](../extension/README.md#docker-development-proxy) |

For a URL you assemble yourself, encode the entire engine address with `encodeURIComponent`, including the `#` before the token. For example, `http://127.0.0.1:23760/#TOKEN` becomes `?docker=http%3A%2F%2F127.0.0.1%3A23760%2F%23TOKEN#containers`. Here `TOKEN` is a placeholder. The final `#containers` selects the workbench view.

## Webview protocol

The [VS Code host](../extension/container-tools/src/view-host.ts) and the standalone workbench implement the same [webview messages](src/protocol.ts).

1. The host loads `views.css`, `<div id="root"></div>` and `views.js`.
2. The view sends `ready`. The host replies with `show`, including the view name, parameters and saved state.
3. The host calls `serveMessages(channel, connection)` once per webview. Both sides exchange [Docker API messages](../docs/docker-api.md#messages) through `engine`.
4. The view sends `do` to request editor actions such as opening a terminal or another tab. For a question that needs a reply, the view sends `ask` and the host returns `answer` with the same `id`.

The webview's `Content-Security-Policy` must allow scripts and styles from the two files, `font-src data:`, `img-src data: blob:` and the preview origin in `frame-src`. The script loads as a single file without `eval` or modules.

## Status colors and symbols

Views use VS Code theme variables (`--vscode-...`) for fonts and colors. [Cauldron color tokens](src/styles/tokens.css) give these colors consistent meanings.

| Color | Meaning |
|---|---|
| Grey to orange to pale yellow | CPU time from idle to one full CPU. Light themes use dark red for the highest value |
| Teal | Incoming data, such as a response or an image layer |
| Green | Running container |
| Red | Failure or refusal |

Symbols also indicate container state. A disc means running, a ring means stopped and a cross means failed.

## Live network map

The map shows processes and their connections over [Gossamer](../docs/how-it-works/network.md#gossamer), Cauldron's virtual network. The [recorder](src/model/machine.ts) opens a stream with `GET /cauldron/v1/machine`. It requests four updates a second while the map is visible.

- Containers appear as pots. Each bubble represents a process. Size indicates memory use and color indicates CPU time. The bubble bursts when the process ends.
- Networks appear as overlapping sheets beneath their containers. A container on two networks sits on both sheets.
- Connections appear as threads that light up as data moves. Transfers can take less than a millisecond. The animation slows them down while preserving their order.
- Failed connections have a loose thread and a reason below the destination name.

[`map/scene.ts`](src/views/map/scene.ts) controls the visible objects and their motion. [`map/layout.ts`](src/views/map/layout.ts) positions them. [`map/renderer.ts`](src/views/map/renderer.ts) redraws the map with WebGL only when something changes.

## Ports and traffic with cauldron-bridge

A browser page cannot listen on a TCP port on your computer. The optional [cauldron-bridge](../bridge) opens available published ports on the computer and forwards connections to the containers. It also carries outbound connections. Services on a shared container network can communicate directly.

The [bridge](../docs/installation/bridge.md) view helps you connect containers to servers outside Cauldron and open ports on your computer. It shows the startup command and any errors. The line on the map stays disconnected until the bridge answers. After that, the view lists open ports and unreachable destinations. It uses the [`through` field](../docs/docker-api.md#runtime-statistics) to show only traffic carried by the bridge.

## Machine simulation

By default, the development workbench pairs the engine with a JavaScript [simulation of images, files, processes and connections](src/simulation). [Workbench services](src/workbench/services.ts) exercise Compose, published ports, health checks and volumes. Each page load starts with fresh simulated storage.

The browser console exposes a simulated PC as `pc`. Call `pc.startBridge()` to start the simulated bridge and `pc.visit(8081)` to request `http://localhost:8081` through it.

## Source directories

| Folder | Contents |
|---|---|
| `src/views` | One folder per view |
| `src/model` | Container, process and time data for the views |
| `src/ui` | Buttons, menus, tables and charts |
| `src/simulation` | Machine simulation |
| `src/workbench` | Standalone host for the views |
| `themes` | Theme colors from VS Code |
| `test` | Chrome tests |
