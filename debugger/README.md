# Debugger startup scripts for containers

When you [set a breakpoint in `sum.js`](../docs/using/editor.md#inspecting-a-variable) and press `F5`, Node.js starts in `shop-dev`. A startup script tells the [editor](../docs/how-it-works/workspace.md) where to connect before Node.js runs the file. The editor can then stop on the first pass through the loop and show `number` equal to `1`.

The JavaScript debugger [js-debug](../extension/js-debug) and the [Python debug adapter](../extension/debugging) run in the browser. The container needs the language runtime. Cauldron supplies the debugger helpers, so these launches need no separate debugger installation or download on `F5`.

## Debugger connection sequence

1. The adapter creates a [named pipe](../extension/debugging/src/pipes.ts) (FIFO) in the container. It starts the program with `NODE_OPTIONS` and `VSCODE_INSPECTOR_OPTIONS` for Node.js or `PYTHONPATH` and `CAULDRON_DEBUG` for Python.
2. The startup script opens a port on the container's `127.0.0.1`, writes one line of JSON with the connection details to the pipe and waits.
3. The adapter connects through the engine, sets the breakpoints and lets the program continue. The debugger port needs no published port or bridge.

Child processes that inherit the variables can report their own ports through the same pipe. This lets a watcher such as `node --watch` or `uvicorn --reload` restart the program and keep its breakpoints. If the pipe has no reader, new programs continue without a debugger.

For programs already running, see [attaching to Node.js](../extension/js-debug/README.md#attach-to-a-running-program) and [attaching on a breakpoint](../extension/debugging/README.md#attach-on-breakpoint).

## Build and test the helpers

Dev environments include `/opt/cauldron/debug` in [Cauldron's tools](../cli/tools/README.md). The editor can also [copy the Node.js script](../extension/js-debug/src/container.ts) into a container that lacks it and [unpack the Python helpers](../extension/debugging/src/python/tools.ts) under `/tmp`.

| File | Role in the container |
|---|---|
| [`js/bootloader.js`](js/bootloader.js) | Opens the Node.js inspector before the program runs |
| [`python/sitecustomize.py`](python/sitecustomize.py) | Loads debugpy and starts the Python listener |
| [`python/attach.py`](python/attach.py) | Loads the helper in a running Python process |
| `python/debugpy` | [debugpy](https://github.com/microsoft/debugpy) 1.8.23 without compiled components, the standalone adapter or the launcher |

After [setup](../docs/development/README.md#build-requirements), run the following command from the repository root. [`build.ts`](build.ts) downloads the debugpy package if needed and verifies its checksum.

```sh
node debugger/build.ts   # Prints the folder with the result, 3.5 MB
```

Run `npm run test:debug` in `editor/` after a full build. The [JavaScript test](../editor/tests/debug.test.mjs) checks the first two values of `number` and the final terminal output. The suite also includes [Python](../editor/tests/debug-python.test.mjs) and [running services](../editor/tests/debug-service.test.mjs).
