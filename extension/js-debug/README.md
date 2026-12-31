# JavaScript and TypeScript debugging with js-debug

When you pause a program at a breakpoint, the [editor](../../docs/how-it-works/workspace.md) shows the variables from the running program. For example, in the [debugging guide](../../docs/using/editor.md#inspecting-a-variable), you can inspect the current number each time a loop adds it to a sum.

The [Node.js process](../../docs/how-it-works/programs.md) pauses inside the development container. VS Code's [js-debug](https://github.com/microsoft/vscode-js-debug) runs in the browser and reads the values through the process's inspector.

[`build.ts`](build.ts) bundles the original js-debug 1.151.0 code with Cauldron's [Node.js modules](../node-api). The first build downloads the release and checks its checksum. After [setup](../../docs/development/README.md), run these commands from `extension/`. Replace `<folder>` with the output directory. The tests use Cauldron’s engine and machine in Node.js, with a stand-in for VS Code.

```sh
node js-debug/build.ts <folder>   # The result is a VS Code extension
npm run test:js-debug             # requires the engine build (core/scripts/build.ts web)
```

## Connection to the Node.js inspector

On a desktop, js-debug loads a startup script through `NODE_OPTIONS=--require …` and starts a second Node.js process to relay messages over a Unix socket. In Cauldron the startup script announces the inspector's address through a named pipe. The debugger then connects to the inspector through Cauldron's container engine.

```mermaid
sequenceDiagram
    title Debugging a Node.js program in a container
    participant D as js-debug in Chrome
    participant E as Container engine
    participant N as Node.js in the container
    D->>E: Launch with bootloader.js
    E->>N: Start the program
    Note over N: Open the inspector
    N-->>E: Write the address to a pipe
    E-->>D: Relay the address
    D->>E: Connect to the inspector port
    E->>N: Forward debugger requests
    N-->>E: Report a breakpoint
    E-->>D: Return the paused state
```

- [`debugger/js/bootloader.js`](../../debugger/js/bootloader.js) opens the inspector on a free port of `127.0.0.1` and writes one line identifying the process and address. `src/container.ts` supplies the script when a container lacks Cauldron's tools.
- [`src/inspectors.ts`](src/inspectors.ts) reads each announcement and opens a WebSocket to the corresponding inspector. Child processes that load the script announce themselves the same way.
- `@cauldron/node-api` routes process, file and socket operations to the container. Source map processing runs in Chrome.
- `src/vscode.ts` connects js-debug to in-page debug sessions and container terminals. Telemetry and experiments are disabled.

## Supported debugging features

For Node.js, js-debug supports conditional breakpoints, log points, stepping, variable changes, `launch.json` with `node` and `pwa-node`, child processes, source maps and TypeScript run directly by Node.js.

Unsupported targets include desktop browsers (`chrome`, `msedge`), another VS Code instance (`extensionHost`) and WebAssembly with DWARF. Opening CPU profiles as files is also unsupported.

## Attach to a running program

Set `"request": "attach"` and an inspector port in `launch.json` to connect directly. For [automatic attachment on a breakpoint](../debugging/README.md#attach-on-breakpoint), `cauldron.js-debug.attach` uses [`src/attach.ts`](src/attach.ts) to signal a running Node.js process with `SIGUSR1` and load `bootloader.js`. This route needs no launch configuration.

A hidden debug terminal lets js-debug track processes that restart under a watcher such as `node --watch`. If the program runs in a different environment container, `localRoot` and `remoteRoot` map the editor's paths to the program's paths.
