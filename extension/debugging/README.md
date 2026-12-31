# Python debugging and automatic attachment

This built-in [editor](../../docs/how-it-works/workspace.md) extension starts Python programs under a debugger and connects breakpoints to running environment services. If a Python API already runs in a service container, you can stop at the line that handles a request there. For JavaScript and TypeScript, [VS Code's js-debug](../js-debug) handles the connection to Node.js.

After [setup](../../docs/development/README.md), run these commands from `extension/`. Replace `<folder>` with the output directory. The tests use Cauldron’s engine and machine in Node.js, with a stand-in for VS Code.

```sh
node debugging/build.ts <folder>   # The result is a VS Code extension
npm run test:debugging             # requires the engine build (core/scripts/build.ts web)
```

## Python debug adapter

By default, Cauldron handles `launch.json` configurations with type `debugpy` or `python`. If an installed debugger provides one of these types, [`src/own-types.ts`](src/own-types.ts) leaves that type to it. [`src/extension.ts`](src/extension.ts) keeps the `cauldron-python` adapter for Cauldron's own sessions.

[debugpy](https://github.com/microsoft/debugpy) runs inside the Python process. Cauldron supplies the `python.tgz` archive (545 KB). On first use in each container, `src/python/tools.ts` extracts it under `/tmp`, including in services with their own Python installation.

The editor can start the program and exchange Debug Adapter Protocol messages directly, so it handles the work of debugpy's usual adapter and launcher processes.

| Source | Role |
|---|---|
| `src/python/configuration.ts` | Infers the virtual environment, `.env` and template framework when omitted from `launch.json` |
| `src/python/programs.ts` | Starts a program in a terminal or for the Debug Console and creates sessions for Python subprocesses |
| [`src/python/adapter.ts`](src/python/adapter.ts) | Connects one session and relays its messages |

## Attach on breakpoint

When you set a [breakpoint](../../docs/using/editor.md#inspecting-a-variable), [`src/running/connect.ts`](src/running/connect.ts) looks for a running Node.js or Python process whose package contains the file. `src/running/programs.ts` distinguishes applications from launchers.

- `src/running/containers.ts` compares mounts to locate the file in each environment container. `src/running/copies.ts` compares file contents for images with their own copy. The debugger skips services with an older copy. If it connects to another matching process, the editor can omit the warning about the old copy. Rebuild the affected service to use the edited file.
- `src/running/newcomers.ts` checks programs that start later. After a manual disconnect, the watcher skips the same process. While **Run Without Debugging** is active, the watcher skips newly started programs. Adding or changing a breakpoint still triggers an attachment attempt.
- For other languages, [`debuggers.ts`](../../editor/overlay/src/vs/code/browser/chromeExtension/debuggers.ts) reads the languages and attach settings from each installed debugger's manifest. `src/running/others.ts` checks the development container for executables with matching source paths in their debug information. This lookup misses programs built without paths and .NET programs whose code is separate from the executable.

### F5 and launch configurations

Without `launch.json`, `F5` can connect to a service already running the open file or offer another launch. [`src/start/key.ts`](src/start/key.ts) lets `F5` start a program when all current sessions are attachments. If a program is paused, `F5` resumes it and suppresses new launches for one second.

`src/running/ports.ts` resolves an address in `launch.json` to a container port, a published port or a service port. A process already running debugpy accepts one debugger connection on its port.

### Python processes and reloaders

[`attach.py`](../../debugger/python/attach.py) loads debugpy into a running Python process using `sys.remote_exec` on Python 3.14 and later or the process's memory on older versions. The program waits during the initial load, which can take several seconds.

Python runs the script when its main thread wakes. An idle Gunicorn worker can sleep for 15 seconds, so the helper sends `SIGWINCH` if the worker handles that signal. Forked Gunicorn workers inherit the debugger. Reloaders such as `uvicorn --reload` pass debugger variables to replacement processes. Flask's reloader waits for its child to exit and receives the variables before starting the next one.

## Shared debugger utilities

| Source | Role |
|---|---|
| `src/pipes.ts` | Carries startup messages from a container to the page, also used by js-debug |
| `src/terminal.ts` | Leaves the output and a shell in the terminal when the program exits, also used by js-debug |
| `test/vscode.ts` | Provides a stand-in for VS Code in tests without a browser |

Run `npm run test:debug` in `editor/` for the editor tests, including Python, JavaScript, Compose services and installed debuggers.
