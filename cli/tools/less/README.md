# The Git pager in Cauldron

The [bundled terminal](../../terminal/README.md) uses GNU less as Git's pager. With `LESS=FRX`, a colored `git diff` keeps its colors and short output such as `git branch` returns to the prompt without filling the screen with `~`.

The [tools image](../README.md) installs GNU less 710 at `/opt/cauldron/bin/less` in place of BusyBox's pager. In a dev environment, the environment's own `less` can take precedence. The bundled version runs as Wasm through [wosix](../../../docs/how-it-works/kernel.md).

## Build GNU less

After [build setup](../../../docs/development/README.md), run this command from the repository root.

```sh
cli/tools/less/programs.sh   # prints the folder that belongs in /opt/cauldron: bin/less and share/licenses/less/LICENSE
```

All worktrees share the result in `.cache/wosix-less`.

`build.sh` unpacks the verified source archive (`VERSION`), copies `defines.h`, `termcap.h`, and our minimal xterm `termcap.c` (so `less` needs no ncurses or terminfo database), compiles with `wosix-cc`, and strips with `wasm-opt`.

## Tests

The [terminal tests](../../terminal/test/less.test.ts) check the version, bundled license, colors, UTF-8 without `LANG`, paging, search and exit to the shell. After the full build, install the terminal's test dependencies and run the tests from the repository root.

```sh
npm ci --prefix cli/terminal
node --test cli/terminal/test/less.test.ts
```
