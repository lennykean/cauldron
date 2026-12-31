# `cauldron` command line

`cauldron` is the Docker-compatible client in [Cauldron's terminal](terminal). When you run `docker ps` there, the client asks the [container engine](../docs/how-it-works/engine.md), wci, for its running containers. The list includes the terminal itself. In a dev environment the same engine applies the [environment's access limits](../docs/docker-api.md#environment-access-limits).

The Rust client runs as a Wasm program using [wosix](../docs/how-it-works/kernel.md) in Cauldron and as a native program on macOS or Linux. It also works with Docker engines over the Docker API. See the [command line guide](../docs/automation/cli.md) to choose a terminal, check the engine and use the output in scripts.

## Cauldron commands

Run these commands in the [bundled terminal](terminal/README.md). They use [Cauldron's additions to the Docker API](../docs/docker-api.md#cauldron-api-extensions). Commands with `project-` in their names manage environments. The bundled `docker` recognizes the hyphenated commands. To open an environment shell use `cauldron open`. The client reports `docker open` as an unknown command.

| Command | Purpose |
|---|---|
| [`open`](../docs/automation/cli.md#run-a-command-in-an-environment) | Start a shell or run a command as soon as the dev container is available. An image or repository can create a new environment, as in `cauldron open acme/shop`. For an empty environment, use a name and a template such as `cauldron open --name shop python+node`. |
| `project-ls`, `project-start`, `project-stop` | List, start or stop environments. `project-start` waits for the startup operation to finish. |
| `project-rebuild`, `project-rm` | Rebuilding or removing a container discards its writable layer, including files saved only there. Copy important files to a volume you will keep. `project-rm --volumes` also deletes environment files and data volumes, including any databases stored there. Download a [backup](../docs/using/saving.md#downloading-a-backup) first. |
| `bridge-on`, `bridge-off`, `bridge-status` | Connect to or disconnect from [cauldron-bridge](../docs/installation/bridge.md), or check its status and failed connections. |
| `live-view` | Show running programs, CPU and memory use, and connections between containers. |
| `login-ls` | List logins, keys, variables, files and the environments allowed to use them. Secret values are omitted. |

The client recognizes `moment-*` commands such as `moment-save` and `moment-restore`. Cauldron's web app and browser extension don’t support these [runtime snapshots](../docs/docker-api.md#saved-states-and-recovery). Use [Suspend or a backup](../docs/using/saving.md) to keep your work.

## Docker CLI compatibility

Supported commands follow Docker's flags, tables, messages and exit codes. The [comparison tests](#command-and-output-tests) cover both successful and failed commands.

- `--version`, `version` and `info` identify the Cauldron client. `docker --version` starts with `Docker version` and includes `build Cauldron`.
- `context ls`, `context show` and `context inspect` know only the default context. For another engine, use `--host` or `DOCKER_HOST`.
- The client has no Swarm, plugins or Docker Content Trust.
- `build` uses a single builder, the engine. Commands such as `buildx create` are unavailable. In Cauldron, the engine can read a local build folder directly. Outside Cauldron or with `DOCKER_BUILDKIT=0`, the client sends the folder as an archive through Docker's API. This older protocol lacks `--secret`, `--build-context`, `--no-cache-filter` and `--check`.
- `build` leaves out the line with the name of the builder. `--ssh`, `--attest`, `--annotation`, `--ulimit` and more than one `--platform` fail with a message.
- In Cauldron's terminal, `-v ./src:/app` and `--mount` resolve source paths in that terminal. To share a folder with another container, keep it in a volume or a bind mount such as Cauldron Home. The [client](src/mounts.rs) rejects folders that exist only in the container's writable layer.
- Engine connections use `unix://` or plain `tcp://`. TLS and SSH transports are unsupported.
- When you run `docker login` in an environment, Cauldron's engine normally saves the [external registry login](../docs/logins.md#registries) and lets that environment use it across the registry. By default, the client writes the username and the marker `kept-by-cauldron` to `~/.docker/config.json`. Use `--config` or `DOCKER_CONFIG` to select another directory for `config.json`.
- For a registry on `localhost`, the client stores credentials in that file. This can also happen if the engine already holds 20 registry logins created by the environment.
- `docker logout` removes only the client's entry. To withdraw an environment's permission to use a saved login, open **Logins and Secrets**, select the login and choose **Revoke** beside the environment.
- The client does not call credential helpers. Docker Hub login requires a username and a password or access token.
- If another program on the computer already uses a [published port](../docs/networking.md#ports), Docker refuses to start the container. Cauldron starts it. With cauldron-bridge connected, `run`, `start`, `restart` and `compose up` warn about the conflict. `ps` shows this warning only when standard error goes to a terminal and `--quiet` is off.
- `images` leaves out `CONTENT SIZE` if the engine does not know which parts of an image are there.
- `compose` needs Cauldron's engine. `compose bridge`, `publish` and `alpha` are missing, and so is `--dry-run`.
- `compose restart` and `scale` say on a terminal that a container has started. Docker Compose leaves that out.

## Build and run the client

Follow the [build setup](../docs/development/README.md) and run these commands in `cli/`. Sourcing `../tools/env.sh` selects the Docker context `colima-cauldron` on macOS or `cauldron` on Linux. The native Cauldron client recognizes only the default context. Use Docker's CLI to look up the project socket and pass it to Cauldron with `--host`.

```sh
. ../tools/env.sh
cargo build
project_host=$(docker context inspect "$DOCKER_CONTEXT" --format '{{.Endpoints.docker.Host}}') &&
  target/debug/cauldron --host "$project_host" ps
```

If you have a Docker engine listening on the following TCP port, you can also select it with `DOCKER_HOST`.

```sh
DOCKER_HOST=tcp://127.0.0.1:2375 target/debug/cauldron run --rm -it alpine
```

## Command implementation

| Source | Responsibility |
|---|---|
| [src/commands/docker.txt](src/commands/docker.txt), [compose.txt](src/commands/compose.txt), [cauldron.txt](src/commands/cauldron.txt) | Command, flag and help definitions for `flags.rs` and `help.rs` |
| [src/commands/](src/commands) | Convert flags into requests and format the results |
| [src/compose/](src/compose) | `cauldron compose`. wci does the work ([Compose projects](../docs/docker-api.md#compose-projects)), and this shows it |
| [src/build/](src/build) | `cauldron build`. wci does this work, too ([Builds](../docs/docker-api.md#builds)), and this shows the steps as BuildKit's client does |
| [src/engine.rs](src/engine.rs), [src/http.rs](src/http.rs) | The connection to the engine |
| [src/stream.rs](src/stream.rs) | Input, output, window size, signals and detach keys for `run`, `exec` and `attach` |
| [src/go/](src/go) | Go templates for `--format`, tables, sizes, times and quoting |
| [src/completion.rs](src/completion.rs) | What the Tab key offers. A shell asks with `cauldron __complete WORDS...`, as it asks Docker's client |
| [src/sys.rs](src/sys.rs) | Unsafe operations on terminals, signals and `poll` |

- **One thread.** Whatever waits, waits in `sys::wait` for all files at once. wosix has no threads for Rust programs yet.
- `--format` sees what Go sees. `docker inspect --format` works on Go's structures, not on the JSON of the engine. `scripts/go-types.ts` reads their fields from Docker's sources into [src/go/types.txt](src/go/types.txt).
- Output goes through [src/output.rs](src/output.rs) so the client can handle a closed pipe. `println!` can panic when the reader exits early.

## Command and output tests

For ordinary tests, leave `CAULDRON_RECORD` and `CAULDRON_LIVE` unset. Either variable switches on [destructive tests against a live engine](#record-or-compare-against-a-live-engine).

```sh
cargo test                       # everything
cargo test --test docker images  # one file of command lines
```

`tests/docker` compares this program with Docker's own client. The command lines are in [tests/docker/cases/](tests/docker/cases), more than a thousand of them, also with mistakes, with `--help` and with the Tab key. They have been run once with Docker's client and a real engine, and a relay between the two has written down both sides. The test plays the engine's side to our program. Output, exit code and all requests have to be the same as in the recording. This needs neither Docker nor a network. On Linux, install `bsdtar` first, for example from the package `libarchive-tools`. macOS has it as `tar`.

[cases/projects.txt](tests/docker/cases/projects.txt) covers `compose`. Docker Compose handles projects in the client. Cauldron delegates that work to wci. Each recording uses the same engine twice, first with Docker's client for the expected output, then with Cauldron's for the requests and responses. The [tests/wci](tests/wci) server handles projects through wci and forwards other requests to Docker.

Builds with BuildKit cannot be recorded like this, because its protocol is not a list of requests. [cases/build.txt](tests/docker/cases/build.txt) has builds with the old builder, and [cases/buildx.txt](tests/docker/cases/buildx.txt) what fails before a build begins. For the output during a build, [tests/build](tests/build) has what BuildKit tells about four builds, and how Docker's client shows it as text and on a terminal. The tests of `src/build` make the same from it.

[cases/own.txt](tests/docker/cases/own.txt) uses handwritten engine responses and expected output for Cauldron commands. For `moment-*` commands, these fixtures check the requests the client sends and how it displays a simulated response.

`tests/on-wosix.sh` runs the same cases with the wosix build, in a new container for each command.

```sh
tests/on-wosix.sh images     # one file, or all of them in about 20 minutes
```

### Record or compare against a live engine

**Use only a disposable test engine.** With either `CAULDRON_RECORD` or `CAULDRON_LIVE`, the [test runner](tests/docker/run.rs) deletes containers, volumes, networks and images on the target engine before and after the test run. To record the image commands again, substitute your disposable engine's address below.

```sh
CAULDRON_RECORD=tcp://127.0.0.1:2375 cargo test --test docker images -- --nocapture
```

- To compare an engine such as wci with an existing recording, replace `CAULDRON_RECORD` with `CAULDRON_LIVE`. This runs the Cauldron client against that engine.
- `CAULDRON_NEW=1` keeps what is recorded already. This is enough for new lines that need nothing from the ones before them.
- `projects` needs `cargo build --manifest-path tests/wci/Cargo.toml` before. After a change in wci, `CAULDRON_WCI=1` records only its part again, and keeps the one of Docker Compose.
- The client is Docker's own one, at the path in [main.rs](tests/docker/main.rs). Most recordings are from Docker 29.5.0 and Docker Compose 5.8.1. [cases/contexts.txt](tests/docker/cases/contexts.txt) ran without an engine. The recording used 29.5.0 for `context inspect` and the Linux client 29.10.2 for the rest.
- `CAULDRON_REGISTRY` is a registry that has the images `library/alpine` and `library/busybox`, as the engine sees it. Push and login use a second registry, which runs in the engine.
- [case.rs](tests/docker/case.rs) defines the settings before a command, including input, terminal keystrokes, variables and files.

## Sources of help text and messages

The help texts, messages and names of fields come from Docker's [client](https://github.com/docker/cli), [Docker Compose](https://github.com/docker/compose) and [Moby](https://github.com/moby/moby), which are under the Apache License 2.0. The code is ours.
