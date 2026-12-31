# Container tools API for VS Code extensions

Cauldron's built-in container tools connect VS Code to the files and programs in a container. When you choose **Source Control**, for example, the built-in [Git extension](../git) can run `git status` in the same directory as the terminal and read the results while the command runs.

The [editor](../../docs/how-it-works/workspace.md) does this without a VS Code server in the container. [`api.ts`](api.ts) defines the operations available to built-in extensions such as Git and [js-debug](../js-debug). [Installed extensions](../../docs/how-it-works/workspace.md#vs-code-extension-host) use a separate [implementation of Node.js APIs](../../node/README.md).

```ts
import type { ContainerTools } from '../container-tools/api.ts';

export async function activate(context: vscode.ExtensionContext) {
  const tools = await vscode.extensions.getExtension<ContainerTools>('cauldron.container-tools')!.activate();
  const environment = await tools.environment;
  if (!environment) return; // This window is in no container.

  const { stdout, stderr, ended } = environment.spawn('git', ['status', '--porcelain']);
  const [text, problems, { code }] = await Promise.all([new Response(stdout).text(), new Response(stderr).text(), ended]);
}
```

## Active container for a window

A window has one active container for environment files, search and the default terminal. The address can identify a development environment (`?project=shop`) or a container (`?container=web`).

- `activate()` returns without waiting for container startup. `tools.environment` resolves when the container runs, or to `undefined` in a window with no container. A startup failure appears in the window and the promise stays pending until startup succeeds.
- An extension keeps the same environment while running. A rebuild replaces the container and VS Code restarts its extensions.
- `tools.open('web')` returns another running container by name or ID without switching the window.

## Container file access

Explorer can show an environment's files while its development container is still starting. The editor changes how it resolves file paths when the container becomes available.

Before the editor assigns a container to an environment, `file:` paths under the environment folder resolve to its volume. Other `file:` paths normally fail with `FileNotFound`. Once the container is assigned, `file:` paths refer to the container, including `file:///etc/hosts` and `file:///tmp`. For `file:///workspaces/shop/server.js`, `uri.fsPath` matches the path in debugger and language server output.

- For `stat` and `readFile`, the editor first checks for [bundled TypeScript files](src/editor-files.ts) under `/vscode/extensions/node_modules/typescript`. These read-only files are available even before the container is assigned.
- Paths, labels and terminals follow Linux conventions on every computer. Use case-sensitive paths with `/` separators. The browser's platform determines keys and fonts, so avoid using `navigator` for path handling.
- `vscode.workspace.fs`, `createFileSystemWatcher`, `findFiles` and search can access environment files before the container runs.
- Other containers use `container://ID/path` and volumes use `volume:/NAME/path`. Cauldron Home (`cauldron-home:/root`) can contain private files. It opens in the Cauldron workspace, where installed extensions and environment agents are absent. See [folders in Explorer](../../docs/using/environments.md#choosing-a-folder-in-explorer).
- In an environment window, `openWish` in [`src/folders.ts`](src/folders.ts) opens files from the environment volume before assignment and from the active container afterwards. It reveals a directory in Explorer only if it belongs to the active container and lies within the workspace.
- All other requests switch the same browser tab to the main Cauldron view, which gets the address through `_cauldron.showFiles`. A link to Cauldron can have it as `?files=ADDRESS`. This includes every file while the environment is stopped, volume directories before assignment and explicit `volume:` addresses for the mounted environment afterwards.

## Start and connect to programs

`environment.spawn(command, args, { cwd, env })` returns a `Program` immediately. The default working directory is `environment.folder`. Programs started this way end with the extension. Use a terminal for programs that should survive an extension restart.

- `stdin`, `stdout` and `stderr` are web streams of bytes. Close `stdin` to signal end of input. Read both outputs or cancel the unused stream. For example, `stderr.cancel()` discards standard error. A full stream with 1 MB unread blocks the program.
- `ended` resolves to `{ code, signal }` after the final output. Both `ended` and `pid` reject on startup failure, for example with `ENOENT` for a missing program or `EACCES` for a file that cannot execute.
- `pid` resolves to the container process ID. `kill(signal)` signals that process alone and defaults to `SIGTERM`. Use `ps` inside the container to identify children and process groups. `kill -- -PID` targets a group with that ID.
- `environment.connect(port)` reaches a listener in the container, even on `127.0.0.1`. Without a listener it rejects with `code: 'ECONNREFUSED'`.

### Environment variables

`env` overrides `environment.env`. A value of `undefined` omits a variable. In a development environment, `PATH` starts with `/opt/cauldron/starters` for agent launchers. The container and login shell paths precede `/opt/cauldron/bin` and finally `/run/cauldron/bin` for [tools supplied on demand](ready/programs.ts).

[`login.ts`](login.ts) probes the shell once per window for changes such as additions to `PATH` in `.profile` or `.bashrc`. `userEnvProbe` in `devcontainer.json` controls which startup files the shell reads. Extensions, tasks and agents wait for the result. A terminal opened directly uses it only if available. After 10 seconds the probe reports a timeout and programs use the container's environment. The next time the window loads, the probe picks up changes to shell startup files.

## Terminals

`environment.openTerminal({ name, command, args })` opens a terminal in the container. Omitting `command` starts a shell in the environment folder. Set `isQuiet` to keep the current terminal in front. The keyboard shortcut, plus button, tasks and `createTerminal({ name, shellPath, shellArgs, cwd, env })` use the same default container.

[`src/run.ts`](src/run.ts) opens a terminal for each `run` command in [`.cauldron`](../../docs/cauldron-file.md), such as `npm run dev`. One window starts these commands once per environment startup. After `Ctrl+C`, the terminal provides a shell.

The page owns [terminals](terminals/), so they survive an extension restart. [VS Code's terminal backend](../../editor/overlay/src/vs/code/browser/chromeExtension/terminals.ts) exposes `terminal.processId` as the machine process number. `CAULDRON_TERMINAL` identifies the terminal. Set `shellPath` with `shellOf(ID)` from [`terminals/addresses.ts`](terminals/addresses.ts) to use another container.

## Coding agent sessions

The [coding agent panel](../../docs/automation/agents.md) shows sessions, activity and a terminal. The panel requires Cauldron's engine and is unavailable with a Docker Engine backend.

A session uses an [engine terminal](../../docs/docker-api.md#terminals) through `client.terminals`. Closing the panel or reopening an environment can leave its session running while the engine and container stay up. Reloading the [web tab that owns the engine](../../editor/README.md#engine-ownership-across-tabs) interrupts programs in connected tabs.

`workOf` in [`agents/index.ts`](agents/index.ts) translates terminal status, including OSC 7501 messages from the program, into activity in the session row. Keystrokes entered during startup wait for the prompt to avoid answering initial questions.

### Command lookup and installation

- **Terminal** opens the environment’s shell. Configured commands use the environment’s user and `PATH`. Lookup skips dangling links and link loops. An unreadable or non-executable file blocks installation if no usable copy is on `PATH`.
- For a preset’s original program, Cauldron checks previous installations under `/opt/cauldron-agents/<preset>/<version>/<program>` after `PATH` and before installation.
- Installation uses the configured command. The Claude Code preset runs Anthropic’s install script. If the image has no Bash or no curl of its own, it can use an integrity-checked download when the program command, install command and install arguments match the defaults. Start arguments and the MCP setting do not affect this fallback. Saved commands use their configured installer. A failed lookup or install stops the launch. Cauldron checks the installed executable as the environment user.
- The Claude Code preset supports editor integration at `/opt/cauldron-agents/claude/<version>/claude` when the command is `claude` and MCP is enabled.
- With MCP enabled, a preset’s MCP install command runs after the program is found or installed. `connectAgent` in [`launch.ts`](agents/launch.ts) notes a digest of the command in `~/.local/state/cauldron/mcp-<preset>` and repeats it only after a change. A failure shows a message, and the agent starts without the tools.

### Editor integration

[`src/agents/index.ts`](src/agents/index.ts) uses the engine's [`listen`](../../docs/docker-api.md#programs-in-containers) to open a loopback port at `127.0.0.1` in the container. [`claude.ts`](../agents/src/claude.ts) handles Claude Code's Model Context Protocol (MCP) over WebSocket. The engine identifies the calling container, so another container sharing `localhost` through `network_mode: service:dev` cannot use the port.

The agent can see the last editor selection, including a selection made before startup or before a terminal came to the front. A proposed change opens beside the file without moving keyboard focus. The first answer in the editor or terminal accepts or rejects the change.

The environment stores the port and token for reconnection. Claude Code reads them from `~/.claude/ide/PORT.lock` in the container. The process listed in that file must stay alive.

When checkpoints are enabled, [`registration.ts`](src/agents/registration.ts) runs BusyBox `nc` over a private loopback connection. After a one-time greeting, the editor closes the listener and the process's input. The registration survives command socket restarts and ends when the private connection closes, including on a cold Resume. This connection carries no token. An agent can also run without editor integration.

### MCP tools and marks

The [`cauldron` MCP server](../agents/src/cauldron.ts) uses `/mcp` on the same port. Agents reach it through [`editor-mcp`](../../cli/tools/files/libexec/editor-mcp), a program for MCP over standard input and output that passes messages on to that port. It reads the port, token, session and agent name from the `CAULDRON_EDITOR_*` variables that Cauldron starts an agent with, so every agent has the same entry in its configuration. A session name in the headers matches a terminal label. Over HTTP, which the `claude` starter in terminals uses, long-running tools send a message every 15 seconds while a response is pending. `editor-mcp` waits without a limit. While the editor is away, it tries again for a few seconds and then answers with an error.

- `look_at_editor`, `read_problems` and `show_marks` connect the session to the editor. [`marks.ts`](../agents/src/marks.ts) tracks the numbers, positions and lifetime of marks. [`src/agents/marks.ts`](src/agents/marks.ts) renders them in the editor and list. Marks expire with their terminal even if no window is open.
- [`mark-box.ts`](../../editor/overlay/src/vs/code/browser/chromeExtension/mark-box.ts) displays the input below a mark. `Enter` sends the question, file and line to the originating session in the panel. Marks from other sessions remain in the list.
- [Container tools](../agents/src/containers.ts) include `list_containers`, `read_logs`, `run_in_container`, `change_container` and `make_container`. [`src/agents/containers.ts`](src/agents/containers.ts) applies the environment's limits through `X-Cauldron-As`. The last three request approval through `POST access/ask`. These tools require an environment.

## Test the container tools

After [setup](../../docs/development/README.md), choose a test by the behavior it covers.

- `npm run test:tools` in `extension/` includes [`test/programs-engine.test.ts`](test/programs-engine.test.ts). It exercises the [engine API](../../docs/docker-api.md) in Node.js with in-memory files and [stand-ins](../../core/crates/stand-ins) for commands such as `sh`, `cat`, `echo`, `env`, `ls` and `tee`.
- `npm run test:page` in `editor/` includes [`environment.test.mjs`](../../editor/tests/environment.test.mjs), which opens a Chrome window with those stand-ins. [`machine.test.mjs`](../../editor/tests/machine.test.mjs) uses real containers and runs with `npm run test:machine`.
- From the repository root, `node tests/story/run.ts panel` and `node tests/story/run.ts editing` cover Claude Code's panel and editor integration in Chromium with a stand-in for the model.
