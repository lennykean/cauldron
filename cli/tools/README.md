# Dev environment tools

Cauldron supplies a basic set of tools in every development container. That's why `git status` can work in an [environment terminal](../../docs/how-it-works/workspace.md) even if the image has no Git. The [container engine](../../docs/how-it-works/engine.md) mounts the bundled `cauldron/tools` image read-only at `/opt/cauldron`.

The engine appends `/opt/cauldron/bin` to the image's `PATH`, so the image's own `git` takes precedence. Use `command -v git` to check the path or `/opt/cauldron/bin/git status` to run the bundled version. The [mount and path setup](../../core/crates/environments/src/create.rs) leaves the original image unchanged.

## Bundled programs and directories

The [CPU emulator](../../docs/how-it-works/programs.md) runs Linux executables such as BusyBox and Vim. The bundled `git` and `cauldron` commands run as WebAssembly (Wasm) programs and call [Baba Yaga](../../docs/how-it-works/kernel.md#wosix) through the [wosix interface](../../kernel/wosix/reference.md).

| Path under `/opt/cauldron` | Purpose |
|---|---|
| `bin/cauldron`, `bin/docker`, `bin/docker-compose` | The command [`cauldron`](..). It needs `/var/run/docker.sock` |
| `bin/git`, `libexec/git-core` | [Git](git) for Source Control and the shell. The port omits Perl, Python, Tcl and some server tools |
| `bin/curl`, `etc/ca-certificates.crt` | [curl](curl), and the authorities that it and git trust in images without a list of their own |
| `bin/sh`, and about 200 others | [BusyBox](linux/busybox.sh) for Linux supplies `ls`, `ps`, `vi`, `tar`, `wget`, `nc`, `kill` and other commands. `busybox NAME` works too |
| `bin/less` | [GNU less](less) preserves `git diff` colors and supports `LESS=FRX` |
| `bin/ssh`, `bin/scp`, `bin/ssh-keygen` and so on, `bin/sqlite3`, `bin/vim` | Ordinary Linux programs from [linux/](linux), with the libraries that they need in `lib/`, and with colors for about 130 languages in Vim. `sqlite3` has to share memory with an app that has the same database open, and wosix does not have that |
| `bin/code`, `bin/xdg-open` | Ask the editor to open a file, a comparison or an address |
| `libexec/askpass` | Asks the editor for a password, for `GIT_ASKPASS` and `SSH_ASKPASS` |
| `libexec/editor-mcp` | The MCP server that [coding agents](../../docs/automation/agents.md#cauldron-mcp) start. It passes messages to the editor, which it finds in the variables of the agent |
| `libexec/tell-editor` | Sends anything else to the editor, for the hooks of agents and for scripts |
| `libexec/editor-link` | Carries commands, program output and connections between the container and the editor |
| `starters/` | The editor puts this directory first on `PATH` in environment terminals. It includes `xdg-open` and the `claude` launcher, which locates the agent and connects it to the editor |
| `debug/` | A Node.js script and Python's debugpy for [debuggers](../../debugger) |
| `libexec/calls`, `libexec/node` | Make Linux calls for the Node that runs in a worker of the page, see the [Node.js runtime for extensions](../../node/README.md). `node` is what extensions find as `process.execPath` |
| `libexec/init` | The first process of an environment whose image has nothing to run. It waits until the container is stopped, and ends with 0 |
| `agents/` | Empty in the image. The [agent installer](../../extension/container-tools/agents/install.ts) unpacks downloaded programs separately under `/opt/cauldron-agents` |

Programs in `libexec` use full paths. Environment terminals start the shell without `-l`, as `docker exec` does, because a login script such as Debian's `/etc/profile` can reset `PATH`.

For extensions, tasks and agents, the editor can query the login shell separately and merge its paths with the container's. See [login.ts](../../extension/container-tools/login.ts).

## Editor link protocol

In an environment terminal, `code --wait sum.js` opens `sum.js` in the editor and waits for its tab to close. The `code` program finds its editor through the socket named by `CAULDRON_EDITOR`. Without that socket the command fails. The [editor command tests](../../editor/tests/code-command.test.mjs) cover both paths.

The editor starts [`editor-link`](programs/src/link.rs) in the container and talks to it through standard input and output. This lets the workbench start programs and handle requests from the shell without a VS Code server. The editor uses [editor-link.ts](editor-link.ts), which has no imports.

For example, this is how the editor connects to the helper process and uses the connection to handle requests from the shell.

```ts
// An exec with Cmd ['/opt/cauldron/libexec/editor-link', '/tmp/cauldron-7.sock'], without a terminal.
const link = await EditorLink.open({ readable: standardOutput, writable: standardInput });

const { output, exit } = await link.run(['git', 'status', '-z'], { folder: '/workspaces/shop' });
const { readable, writable } = link.connect({ port: 9229 });
const { port } = await link.listen({ onConnection: (connection) => serveAgent(connection) });
link.handle('askpass', async ({ arguments: [question], output }) => {
  output(`${await askTheUser(question)}\n`);
  return 0;
});
```

- Set `CAULDRON_EDITOR` to the socket path when starting a terminal, task or agent that needs the editor. Related settings include `GIT_ASKPASS=/opt/cauldron/libexec/askpass`, `GIT_EDITOR='code --wait'` and `BROWSER=/opt/cauldron/bin/xdg-open`.
- `run` starts a command with one request and usually one reply. A Docker exec needs three requests. If startup fails, `LinkError` gives the error code (such as `ENOENT`) and the path that caused it, which can be the working directory.
- Signals reach the whole process group, including child processes.
- `start` lets the editor interact with a running program. A slow reader can hold up that program's output without delaying the others.
- `connect` reaches a Unix socket or a TCP port inside the container. For TCP it tries `127.0.0.1` first, then `::1`. The port can stay unpublished.
- `listen` opens a port on `127.0.0.1` inside the container and forwards incoming connections to the editor.
- Unhandled commands exit with code 127 and a message. Pressing Ctrl+C aborts the command’s `signal`.
- Closing the input stream ends the connection and stops programs the helper started. A new helper replaces a stale socket at the same path.
- After a container restarts, an editor that stayed open registers again and starts a new link. Suspend waits for the replacement and fails if the connection cannot be restored.
- Before a checkpoint, `closeIfIdle()` asks the link to exit only if no command, program or connection needs it. A busy link keeps serving. The editor reopens an idle link on the same socket after the checkpoint. When run as `editor-link SOCKET RUNTIME_SOCKET`, it keeps the name that terminals know as a symlink to a private socket in memory, so that a restart leaves the saved disk unchanged.

### Editor commands

When you type `code --wait a.ts` in a container, the editor decides how to open the file and when to return control to the shell. The `code`, `xdg-open`, `askpass` and `tell-editor` helpers pass their arguments to the editor and display its reply. A new `code` option only needs support in the editor.

To send a named command directly, use `tell-editor`.

```
tell-editor [--quiet] [--input] COMMAND [ARGUMENT...]
```

Use `--input` to forward standard input, as `code -` does. Agent hooks can use `--quiet` to exit successfully when no editor is connected.

The helper sends one line of JSON followed by any input. For example, here is the request for `code --wait a.ts` from the `shop` environment.

```json
{"command":"code","arguments":["--wait","a.ts"],"folder":"/workspaces/shop","environment":{"CAULDRON_SESSION":"7"},"input":false}
```

`environment` includes variables whose names begin with `CAULDRON_` and `SSH_ASKPASS_PROMPT`. The editor can use them to identify the session. The reply consists of zero or more lines with `output` or `errors`, then a final line with `exit`.

```json
{"output":"me\n"}
{"exit":0}
```

### Channel frames

Channels share the input and output of `editor-link`. Each [frame](programs/src/frames.rs) starts with a 12-byte header containing the kind, three zeros, the channel number and the length of the data. Both numbers use 32 bits, highest byte first.

| Kind | Data |
|---|---|
| 1 `open` | JSON that says what begins |
| 2 `data` | |
| 3 `errors` | What a program writes to its standard error |
| 4 `end` | None. This side sends no more |
| 5 `close` | JSON that says how it ended. The last frame of every channel comes from the container |
| 6 `more` | A 32-bit count of bytes consumed. The sender may send that many more |

The editor opens odd-numbered channels and the container opens even-numbered ones. The container sends the first frame on channel 0, for example `{"version":1,"pid":17}`.

| `open` | |
|---|---|
| `{"run":["git","status"],"folder":"/app","environment":{"A":"1","B":null},"input":true}` | Only `run` is needed. `null` takes a variable away. Without `input`, the program gets none |
| `{"port":9229}`, `{"socket":"/run/app.sock"}` | A connection to something in the container |
| `{"listen":0}` | A port in the container. The `open` reply includes the port number, for example `{"port":41234}` |
| `{"closeIfIdle":true}` | On channel 0. The answer is `close` with exit 0 before the link ends, or an error such as `EBUSY` if it stays open |
| `{"from":"socket"}` | A command in the container has connected |
| `{"from":"port","listener":5}` | A connection in the container to the port on channel 5 |

- `close` from the container is `{"exit":0}`, `{"signal":"SIGKILL"}` or `{"error":"ENOENT","path":"git"}`. For connections it is `{}`.
- `close` from the editor ends a connection or a listener. A program receives the specified signal, for example `{"signal":"SIGINT"}`, or SIGTERM by default.
- Each side may send 1 MiB per channel before the other side consumes any of it. `data` and `errors` count together.
- Small answers arrive in one piece. The link holds the output of a program back for up to a millisecond, because most programs end right after it.

## Add a tool to the image

Put a line into `PARTS` in [build.ts](build.ts). A part is a command that builds a folder in the same shape as `/opt/cauldron`, and prints its path. Files keep their mode and links stay as they are. Everything belongs to root. Whatever is large should come as a volume of its own, because this folder is loaded with every page.

## Build and test

After the [full build](../../docs/development/README.md), run these commands in `cli/tools/`. The full build skips this package's test dependencies. The [link tests](test/link.test.ts) exercise both ends of the protocol.

```sh
npm ci
node build.ts          # writes dist/, a few minutes the first time
npm test               # types, and the link from both sides, on this PC and in our kernel
cargo test --manifest-path programs/Cargo.toml
```

The build writes the image's config, its only layer, and both as `dist/image.tar` for `docker load`. The same input makes the same bytes.

BusyBox uses the kernel's pinned [sources and options](../../kernel/busybox). On Linux it builds with GCC, the system Linux headers and a private copy of musl. On macOS it builds in the same Alpine image as the other Linux programs. Worktrees share the result through `tools/reuse.ts`.

The first build of OpenSSH, sqlite3 and Vim takes about ten minutes and needs Docker to run Alpine. Later builds on the same computer reuse `.cache/linux-programs`.
