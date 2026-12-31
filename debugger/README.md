# Debugger startup scripts for containers

Cauldron's debugger runs in the browser. Your program runs inside a container. The scripts in this directory let the editor connect before the program reaches your first breakpoint.

In the [JavaScript example](../docs/using/editor.md#inspecting-a-variable), the script `sum.js` adds three numbers in a loop. Pressing `F5` starts Node.js inside the development container, `shop-dev`. A startup script tells the [editor](../docs/how-it-works/workspace.md) where to connect before Node.js runs `sum.js`. That lets you stop on the first pass through the loop, when `number` is still `1`.

Cauldron supplies the scripts for [js-debug](../extension/js-debug) and the [Python debug adapter](../extension/debugging). The container needs the language runtime. You can press `F5` without installing or downloading a debugger.

## Debugger connection sequence

1. The adapter creates a [named pipe](../extension/debugging/src/pipes.ts) (FIFO) in the container. It starts the program with `NODE_OPTIONS` and `VSCODE_INSPECTOR_OPTIONS` for Node.js or `PYTHONPATH` and `CAULDRON_DEBUG` for Python.
2. The startup script opens a port on the container's `127.0.0.1`, writes one line of JSON with the connection details to the pipe and waits.
3. The adapter connects through the engine, sets the breakpoints and lets the program continue. The debugger port needs no published port or bridge.

Child processes that inherit the variables can report their own ports through the same pipe. This lets a watcher such as `node --watch` or `uvicorn --reload` restart the program and keep its breakpoints. If the pipe has no reader, new programs continue without a debugger.

For programs already running, see [Node.js attachment](../extension/js-debug/README.md#attach-to-a-running-program) and [automatic attachment on a breakpoint](../extension/debugging/README.md#attach-on-breakpoint).

## Build and test the helpers

Dev environments include `/opt/cauldron/debug` in [Cauldron's tools](../cli/tools/README.md). The editor can also copy the [Node.js script](../extension/js-debug/src/container.ts) into a container that lacks it and unpack the [Python helpers](../extension/debugging/src/python/tools.ts) under `/tmp`.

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
