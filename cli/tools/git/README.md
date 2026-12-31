# Git in Cauldron containers

Source Control and the [environment terminal](../../../docs/how-it-works/workspace.md) can run Git even when the environment image omits it. The [tools image](../README.md) supplies `/opt/cauldron/bin/git`. Run that path with `--version` to check the bundled Git version. An image's own `git` normally comes first on `PATH`.

The same Wasm executable runs in arm64 and x86-64 images. It makes system calls through [wosix](../../../docs/how-it-works/kernel.md) and needs no CPU emulation.

## HTTPS and SSH remotes

A remote that looks like an SSH address can use HTTPS. In a full local build, Cauldron routes Git requests for known servers through its [sign-in service](../../../docs/logins.md#git-over-https). For example, a push to `git@github.com:ORG/REPO.git` from the development container can use your GitHub login without contacting an SSH server.

- Direct SSH uses the `ssh` executable on `PATH`. To reach an external SSH server, connect the [bridge](../../../docs/installation/bridge.md).
- HTTPS uses [curl for wosix](../curl). When the bridge is off, the client can ask [Scry](../../../docs/networking.md#scry) to fetch a URL. Git still uses the original address for passwords, credential helpers and redirects. A static site lacks the Git proxy; use the [browser extension](../../../docs/installation/extension.md) for ordinary Git clones, or a [full local build](../../../docs/installation/README.md#from-a-source-checkout) for clones that use Cauldron's managed HTTPS sign-in.
- **Scry settings.** Cauldron sets `url.http://scry/https/.insteadOf` for an image's own Git in the browser extension when the bridge is off. The bundled Git ignores this setting because its libcurl selects the route itself.

## Compatibility with Git on Linux

The port targets the same commands, options, output and file formats as Git on Linux. [compare.ts](test/compare.ts) checks recorded sessions against Alpine's Git of the same release. These differences affect the port.

- It starts programs with `posix_spawn`. `fork` works on wosix, but a program that uses it has to be able to save its stack. That would make git almost twice as large, and slower. Most of the [patches](patches) are about a place where git used `fork`.
- It has no threads. Packing, `git grep` and checking out many files use one CPU.
- It reads files instead of mapping them into memory. wosix has no shared mappings.
- By default Git calls `fsync` after updating references. The [patch](patches/0010-make-references-safe-at-the-end-of-a-command.patch) flushes changes after the final rename, including preceding writes to the same file system. `core.fsync=none` disables this protection. Browser [write durability limits](../../../docs/machine.md#file-storage-and-write-durability) still apply.
- `git fsmonitor--daemon` does not work, because it needs threads. Alpine's git does not have it either.
- System settings come from `/etc/gitconfig`, the standard path used by container images.
- The build omits translations, Perl, Python and Tcl tools (`send-email`, `svn`, `gitk`) and server programs (`git daemon`, `git shell`, `git http-backend`). Most distributions package these separately.
- It cannot push to a server that has nothing but WebDAV (`git http-push`), because that needs an XML parser.

A hook or filter can be any program in the image. For Linux executables, Cauldron uses the [CPU emulator](../../../docs/how-it-works/programs.md).

## Build and update Git

After [build setup](../../../docs/development/README.md), run this command from the repository root.

```sh
sh cli/tools/git/programs.sh   # prints the folder with the result, and builds it first if necessary
```

Keep this layout when adding the output to `/opt/cauldron`.

| Folder | What it has |
|---|---|
| `bin` | `git` and links for `git-upload-pack`, `git-receive-pack` and `git-upload-archive` |
| `libexec/git-core` | Links for git's own commands, shell scripts such as `git-submodule`, and `git-remote-https` with libcurl |
| `share/git-core/templates` | What a new repository begins with |

Git runs aliases, filters and credential helpers using the BusyBox shell at `/opt/cauldron/bin/sh`. For images without a list of trusted authorities, [curl](../curl) supplies `/opt/cauldron/etc/ca-certificates.crt`.

`build.sh` unpacks git's sources, applies [patches](patches), and runs git's own Makefile with [config.mak](config.mak). Each patch says why it is there. The [curl build](../curl) supplies zlib and PCRE2.

All worktrees share the result, in `.cache/wosix-git`. The name of the folder is a digest of everything that goes into it.

To update Git, change the release, source URL and checksum in `VERSION`. Run `sh cli/tools/git/programs.sh` and repair any patches that no longer apply.

Before recording the Linux results again, update the Alpine package version in [compare.ts](test/compare.ts). The script currently installs `git=2.56.1-r0` on Alpine 3.25.1. If the new Git release needs a different Alpine image, update `ALPINE` too. Docker must be able to pull that image through the mirror at `127.0.0.1:5001`. On macOS, [tools/vm.sh](../../../tools/vm.sh) starts the mirror. Then run `node cli/tools/git/test/compare.ts --record`.

## Tests

To compare the bundled Git commands with their Linux equivalents, run the first command from the repository root after building the [bundled tools](../README.md). The other commands cover individual checks. `--record` updates the expected results using Alpine in Docker.

```sh
node cli/tools/git/test/compare.ts            # sessions of git commands, compared with Linux
node cli/tools/git/test/compare.ts rebase     # one of them
node cli/tools/git/test/compare.ts --record   # asks Alpine again, in Docker
node --test cli/tools/git/test/network.test.ts   # HTTP and HTTPS, with the bridge on and off
node cli/tools/git/test/container.ts 'git init a && cd a && git status'   # tries something out
```

The scripts in `test/sessions` use `r` to print a command, its output and its exit code. Fixed names, dates and time zone give the same object names in both systems. The network test uses [curl's local test server](../curl/README.md#tests) with a simulated browser for the Scry route.

With `GIT_TOOLS=FOLDER`, all of them use the programs in that folder. The containers have a home folder of their own, and never see yours.
