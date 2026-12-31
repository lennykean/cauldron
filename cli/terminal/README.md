# Cauldron terminal image

The bundled terminal gives you a shell for managing Cauldron even before you've created an environment. When no environment or container is open, **Open Terminal** starts a container from the built-in `cauldron/terminal` image. That's why `docker ps` lists the terminal itself. A [terminal in an environment](../../docs/how-it-works/workspace.md) opens a shell in its existing development container.

The image includes a shell, BusyBox, the [`cauldron` client](..), Git and Vim. Some tools run as [WebAssembly programs](../../docs/how-it-works/kernel.md#wosix), others as [Linux binaries](../tools/linux). The engine loads the image from the files packaged by [machine/build.ts](../../machine/build.ts). Even a pull of `cauldron/terminal` uses that copy. This keeps the terminal available without a registry and prevents a public image with the same name from getting the engine socket.

## Open a terminal

Follow the [quick start](../../docs/quick-start.md#open-a-terminal) to open the first shell. Its home folder is `/root`. If you opened volumes in Explorer, the shell can start in the first one under `/volumes`. Files saved in Cauldron Home, such as `~/notes.txt`, remain after the shell exits and the engine removes its container.

To start another shell with access to the engine and Cauldron Home, run this command in Cauldron's own terminal.

```sh
cauldron run --rm -it -v /var/run/docker.sock:/var/run/docker.sock -v /root:/root cauldron/terminal
```

[The editor](../../extension/container-tools/terminals/own.ts) uses these Docker API fields when it creates a terminal. It also names the container `cauldron-terminal`, `cauldron-terminal-2` and so on.

| Field | Why |
|---|---|
| `Tty: true`, `OpenStdin: true` | It is a terminal |
| `HostConfig.Binds: ['/var/run/docker.sock:/var/run/docker.sock']` | The client talks to the engine through this socket. The bundled terminal can manage all containers. The same socket in a dev environment has [environment access limits](../../docs/docker-api.md#environment-access-limits) |
| `HostConfig.Binds: ['/root:/root']` | The home folder with its files and the shell's history is still there in the next terminal. [Compose project files](../../docs/docker-api.md#environment-files) must be in a volume. Without this, the image asks for a volume that belongs only to this container |
| `HostConfig.ConsoleSize: [height, width]` | The first prompt already fits the window |
| `HostConfig.AutoRemove: true` | The engine removes the container when the shell exits. Save files you need in Home or a mounted volume |

The image sets the default command, folder and variables. Keep the container's ID as its host name so `cauldron compose` can identify the container.

## Bundled programs and shell settings

- The shell is ash, as in Alpine. The [Linux build](../tools/linux/busybox.sh) keeps the shell and BusyBox utilities in one static executable. The emulator stores their stacks in process memory, so a checkpoint can preserve the current input line and running BusyBox children. The browser holds the stacks of Wasm programs such as `cauldron` and `git`. Let these programs finish before choosing [Suspend](../../docs/saving.md) or the [checkpoint](../../machine/src/moments.ts) will fail.
- `/opt/cauldron` contains the same [tools](../tools/README.md) as a dev environment. The two images share this layer. A second layer adds links at the paths Alpine uses and supplies files in `/etc`.
- `docker` and `docker-compose` are links to `cauldron`, so they also work in scripts and with `xargs`.
- `/etc/shrc` sets a prompt that shows the current directory and the last command’s exit code if it failed. The `ENV` variable points every interactive shell to this file.
- The Tab key completes commands and files. For the words after a command, the shell looks for `/etc/completion/COMMAND` and then for `/opt/cauldron/etc/completion/COMMAND`. It runs the command in that file with the words typed so far. The last word can be empty. After 2 seconds or Ctrl-C, the shell continues without an answer.

Completion returns one suggestion per line, followed by `:` and a number in the format used by the Go library [Cobra](https://github.com/spf13/cobra). Add the flags that apply. Use 1 for an error, 2 to omit the trailing space, 4 to skip files, 8 for a list of file extensions, 16 for directories only and 32 to preserve the order.

## Build and test

After the [full build](../../docs/development/README.md), run these commands in `cli/terminal/`. The full build skips this package's test dependencies.

```sh
npm ci
node build.ts          # writes dist/, about 2 minutes the first time
npm test               # types, the terminal and the Tab key
npm run shell          # compares the shell with Alpine's
npm run sessions       # the same for what people type into it
```

The build writes three files. The same input makes the same bytes.

| File | |
|---|---|
| `dist/terminal.json` | The image's config. Its digest is the ID of the image |
| `dist/terminal.tar` | Its second layer. The first one is `../tools/dist/tools.tar` |
| `dist/image.tar` | Everything, for `docker load` |

- `test/shell.ts` runs the shell tests of BusyBox, 769 for ash and hush, and compares the output line by line with [Alpine shell output](test/expected/shell.json). [shell-differences.ts](test/shell-differences.ts) explains the known differences.
- `test/sessions.ts` types into a terminal, and compares the whole screen after each line with [the recorded Alpine terminal screen](test/expected/sessions.json).
- Both record Alpine again with `--record`, in the Docker that `tools/env.sh` selects.
- `test/engine.test.ts` opens the terminal with the real engine. It needs `dist/` and what `tools/build.sh` builds.
