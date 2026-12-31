# Docker API

[Documentation](README.md) / [Technical reference](reference/README.md)

The Cauldron editor and its bundled `docker` command talk to a container engine called [wci](how-it-works/engine.md). For example, `docker ps` asks for `GET /containers/json`. The reply lists running containers visible to that caller.

Each installation runs its own engine. The browser extension's side panel shares an engine with the extension's editor. The hosted site has a separate engine and separate containers.

Cauldron supports two kinds of [client connection](#client-connections). Inside a container, use the Docker socket at `/var/run/docker.sock` if it's mounted. The editor and side panel exchange messages with wci. Both routes support a subset of [Docker's Engine API](https://docs.docker.com/reference/api/engine/) and [Cauldron-specific requests](#cauldron-api-extensions) for tasks like opening an environment.

- [Docker endpoints](#endpoints), [container options](#creating-a-container), [exec](#running-a-command-in-a-container) and [published ports](#published-ports)
- [Host files](#host-files), [environment identity](#environment-identity), [access limits](#environment-access-limits) and [cleanup rules](#environment-cleanup-rules)
- [Cauldron extensions](#cauldron-api-extensions), [Compose](#compose-projects), [environments](#environments) and [builds](#builds)
- [Runtime statistics](#runtime-statistics), [storage](#storage-usage), [terminals](#terminals), [restarts](#restarts-after-a-reload) and [recovery](#saved-states-and-recovery)
- [Client connections](#client-connections), [messages](#messages), [events](#events) and [errors](#errors)

## API versions

Docker requests accept prefixes from `/v1.44` through `/v1.53`. Omitting the prefix selects the newest supported version. The [TypeScript client](../extension/api-client/src/client.ts) uses 1.45, which supports mounting a subdirectory of a volume. The [command-line client](../cli/src/engine.rs) negotiates a version with the engine unless `DOCKER_API_VERSION` is set. Cauldron-specific routes use `/cauldron/v1/` on their own.

To test with Docker's official client, run the [engine](../core/README.md#run-the-engine) in Node.js on your computer. [`daemon.ts`](../core/web/daemon.ts) forwards requests to wci. The [development proxy](#development-proxy) tests the opposite direction, connecting Cauldron clients to Docker Engine.

## Endpoints

| Group | Endpoints | Limits |
|---|---|---|
| System | `/_ping`, `/version`, `/info`, `/events`, `/system/df` | |
| Containers | list, create, inspect, start, stop, restart, kill, wait, attach, logs, resize, remove, rename, update, pause, unpause, stats, top, archive (`docker cp`), changes, export, commit, prune | |
| Exec | create, start, resize, inspect | |
| Images | list, pull, push, import, inspect, history, tag, remove, save, load, prune, and `/auth` for `docker login` | |
| Builds | build, cancel, and prune the cache. See [Builds](#builds) | BuildKit's protocol is unsupported |
| Networks | list, create, inspect, connect, disconnect, remove, prune | |
| Volumes | list, create, inspect, remove, prune | The only driver option is `rescue`, for [damaged volumes](machine.md#file-damage-and-recovery) |

- `GET /containers/json` lists running containers by default. Use `GET /containers/json?all=1` to include stopped containers.
- **Local registries.** For pulls, pushes, builds and logins, `localhost:5000/app` means the registry in the container publishing port 5000. Another program on your computer may own the same port. In the browser, the engine returns “connection refused” if no container publishes it. The engine running under Node.js on your computer can also try the computer's port.
- `distribution` returns status 501 with an explanation.
- `images/search` searches Docker Hub by default. A registry prefix such as `quay.io/redis` selects another registry. Some registries lack a search endpoint. The engine sends no saved credentials.
- The first message about a layer of a pull has the size of its download in `progressDetail.size`. Docker does not say that.
- wci runs on one machine. It rejects Swarm initialization and joins. Requests for services, nodes, tasks, secrets and configs report that the node is not a swarm manager. Docker plugins are unsupported.
- Without `all`, pruning volumes only removes anonymous ones, as in Docker.
- [Environment cleanup rules](#environment-cleanup-rules) protect environment files during pruning.

### Environment cleanup rules

A volume with no container attached can hold the only copy of an environment's files. wci protects those files even when Docker would consider the volume unused. For other environment resources, pruning depends on the [requesting environment](#environment-identity).

| Environment resource | `prune` with any flags or filters | Explicit `rm`, including `-f` |
|---|---|---|
| Volume holding the environment files | Always kept | Status 409 with `volume is in use` and instructions for removing the environment |
| Development container | Always kept | Docker rules apply. Environment files remain. |
| Stopped services from the environment's Compose file | Kept unless the owning environment requests the prune | Docker rules apply |
| Networks needed by a protected container | Kept while the container is protected | Docker rules apply |
| Other named volumes | Kept unless the owning environment requests the prune | Docker rules apply |
| Named images that neither a pull nor a build can recover | Kept unless the owning environment requests the prune | Docker rules apply |
| Other resources, including containers started manually in the terminal, anonymous volumes, other images and build steps | Docker rules apply | Docker rules apply |

- **Environment removal.** `cauldron project-rm NAME` keeps the environment files. Removing the environment with its volumes from the environment page or with `cauldron project-rm --volumes NAME` deletes those files, including unpushed changes, and the containers' data. Both ask for confirmation by default. `compose down -v` removes only volumes created by Compose.
- **Home and settings.** The home folder, logins and settings are outside the volumes exposed by these requests.
- **Prune response.** Successful requests return status 200. When wci keeps resources, the response can include `"Spared": [{"Kind": "files", "Name": "blog", "Project": "blog"}]`. Possible kinds are `files`, `data`, `container` and `image`. The bundled command summarizes them on standard error.
- **Volume listing.** The `dangling=true` filter excludes the environment files volume so cleanup scripts skip it.
- **Missing files.** If an older version removed that volume, the environment reports `"filesGone": true`. Existing containers can still start. Operations that would recreate them fail.

## Creating a container

A client creates a container with `POST /containers/create`, then starts it with `POST /containers/{id}/start`.

| Supported | Not supported |
|---|---|
| Image, command, entry point, environment, working directory, user, capabilities, `no-new-privileges` | Privileged mode |
| Terminal, standard input, labels, host name | Devices |
| Published ports, networks, the network of another container (`--network container:NAME`), extra hosts | Host networking, and sharing the host's process list |
| Named volumes, `tmpfs`, images (only to read), files and folders in a volume or on the [host](#host-files), and the volumes of another container | Paths on the user's PC |
| Limits for memory, CPUs and the number of processes, limits for each process (`ulimits`), restart policy, automatic removal | Other cgroup settings |
| Read-only files, additional groups, health check, stop signal, stop timeout, size of `/dev/shm`, `init`, settings of the kernel (`sysctls`) | Custom DNS servers. Search domains and options for `/etc/resolv.conf` work |

wci never ignores an option silently. If ignoring it could change how the program behaves, wci refuses the request and names the option. Otherwise it accepts the request and adds a warning to the response.

These options only cause a warning: profiles for seccomp, AppArmor and SELinux in `SecurityOpt`, `OomScoreAdj`, `MemorySwappiness`, `MemorySwap` (no swap here), everything about block devices (`Blkio...`), other log drivers, and what is only for Windows.

Memory limits (`-m`, `docker update -m`, Compose `mem_limit` and `deploy.resources.limits.memory`) count unreclaimable guest memory (`own` + `shared` + `/dev/shm`/`tmpfs`, not clean file cache) and kill the highest-scoring process (`oom_score_adj` honored, `-1000` never killed). A quick jump can go above the limit for a moment, and the browser's own memory for the program is not counted.

`docker update` saves the settings before applying live limits. A failed write leaves the running container alone. If the machine rejects the limits, the engine restores the previous settings.

While a container waits to restart, `docker wait` returns the last exit code if `stop` or `kill` cancels the restart. A request with `condition=next-exit` still waits for the next process exit.

## Running a command in a container

With `shop-dev` running and the [example script](using/editor.md#running-a-file) saved, `docker exec shop-dev node sum.js` starts another process in that container. The request paths omit the Docker API version prefix. Replace `{id}` in the last two requests with the `Id` from the first response.

| Request | Result |
|---|---|
| `POST /containers/shop-dev/exec` with `{"Cmd":["node","sum.js"],"AttachStdout":true,"AttachStderr":true}` | Status 201 and an `Id` for the command. The program has yet to start. |
| `POST /exec/{id}/start` with `{"Detach":false,"Tty":false}` | Stream standard output and error. The original script prints `The sum is 6`. The [edited version](using/editor.md#inspecting-a-variable) prints `The sum is 7`. |
| `GET /exec/{id}/json` | Check `Running` and `ExitCode`. Before the program starts, `Running` is false and `ExitCode` is null. After a successful exit, `ExitCode` is 0. |

With `Tty` false, decode the [output frames](../core/crates/api/src/output.rs) before displaying the result. Each frame has an 8-byte header. Byte 0 selects standard output (1) or standard error (2), bytes 1–3 are zero, and bytes 4–7 give the payload length as an unsigned big-endian integer. A transport chunk can contain several frames or part of a header or payload. Keep the decoder state across chunks. With a terminal, output arrives as one raw stream.

Read the [stream](#client-connections) to completion and check the exit code. An attached start can report a missing executable in the stream and exit with 127. Starting the same command ID again returns 409. For a shell that clients can reconnect to, see [Terminals](#terminals).

## Host files

wci acts as the Docker host. Its files persist after containers are removed. See [Cauldron Settings](using/settings.md) to manage variables and bind mounts from Cauldron Home.

An absolute path in `Binds`, or in `Mounts` with the type `bind`, is a path in this file system:

| Path | What the container gets |
|---|---|
| `/root/.aws`, or any path that is not below | The file or folder of the host. Its home folder is `/root`, with settings for Git from the start |
| `/var/lib/docker/volumes/shop/_data/src` | What is in the volume `shop`, by the path where Docker keeps it. The volume has to exist. The option `Subpath` of a volume does the same |
| `/var/run/docker.sock` | wci's own socket. The socket grants control of containers subject to [environment access limits](#environment-access-limits). Programs inside the container cannot remove or replace the file |
| `/etc/localtime`, `/etc/timezone` | The engine warns and keeps the image's time zone if the file is missing from Cauldron Home. An existing host file mounts normally. |
| `/dev`, `/proc`, `/sys` and their contents | The mount fails because Cauldron's host file system has no such files. |

- If nothing is there, `-v` creates a folder and `--mount` fails. wci looks again at each start. All of this is as in Docker.
- For a missing file, use `:file`, as in `-v /root/.npmrc:/root/.npmrc:file`. wci creates an empty file that the program can populate on first login.
- `docker inspect` lists these mounts as `bind`, including any granted while the container was running. The files live in Cauldron Home. Volume lists and pruning operations exclude them.

## Environment identity

An environment owns its development container, its Compose services and the resources programs create through its Docker socket. For example, the database volume for `shop` can outlive `shop-dev`. The engine needs to know which environment may reuse it.

The engine tracks ownership by a random ID. The label `cauldron.project` displays the environment name on containers, networks and volumes. Only the engine can set this label. API fields and paths that say `project` can refer to that environment. [Compose projects](#compose-projects) have their own naming rules.

Creating another environment named `shop` gives it a new ID. An automatic Git import can reclaim [retained volumes](#retained-environment-volumes) under the same name when the repository address, branch and folder match. A direct `docker compose up` in the bundled terminal also reuses volumes by Compose project name.

### Environment access limits

By default, `docker ps` inside `shop-dev` can list the containers in `shop`. A database in another environment, `blog-db`, stays hidden. This applies to every program in the environment, including a coding agent.

The engine assigns ownership to older development environments and their resources when you open them. Setting Compose labels yourself doesn't create that access boundary.

- **Visibility.** Lists, events and sizes exclude other environments' resources. Looking up `blog-db` by name or ID returns 404 (`No such container: blog-db`). Even on shared built-in networks the caller sees only its own containers. Names are unique across the engine, so a collision can still report `already in use by another environment`.
- **API access.** Under `/cauldron/v1/`, the permitted groups are `projects`, `build`, `artifact`, `files`, `connect`, `listen`, `exec` and `logins`. Other requests default to 403 with instructions for requesting access. Only a Cauldron page can use [`POST access/ask`](#access).
- **Source files.** The same limits apply when the editor runs a Compose file or Dockerfile from the environment. By default the environment sees only the read-only [host files](#host-files) Cauldron supplies. You can grant a [bind mount](using/settings.md#checking-environment-access) with **Read** or **Read and write** access. Writes change the original in Cauldron Home.
- **Image names.** After `docker tag mine node:24`, a build, a commit or a load, the new tag takes precedence only in that environment. Other environments still see the registry tag unless they have their own override. You can use an environment's image by ID from the editor. Cauldron reserves `cauldron/` for bundled images.
- **Image sharing.** Only anonymous pulls from public registries such as Docker Hub or `ghcr.io` for the default platform are shared. Other images belong to the environment that pulled them. It lists images it has pulled, built or used. `docker rmi` leaves other environments' images intact. If a registry requires authentication and the client supplied none, the engine checks [saved logins](logins.md#registries).
- **Build cache.** Each environment has its own cache, including `RUN --mount=type=cache`. A first build in another environment repeats those steps.
- **Networking.** Environments have [separate views of the default network](networking.md#network-isolation-between-environments). Two containers still can't publish the same port.
- **Development container.** Programs in the environment can't stop, restart, pause, rename or remove the container you work in. The error directs you to the environment in the editor.
- **Labels.** The engine warns when a program, file or image tries to supply a reserved `cauldron.` label.

The editor and bundled terminal can manage containers across environments. Some requests, including [machine-wide CPU and memory limits](#cpu-and-memory-limits), require a client outside all containers. This excludes the bundled terminal.

Under [Access](#access), you can grant access to a specific environment. **Everything in Cauldron** (`projects/everything`) covers all containers, volumes and files, including resources outside any environment. It also permits writable mounts of files and folders in Cauldron Home without separate approval for each path. This grant leaves the restriction on machine-wide CPU and memory limits in place.

Revoking access applies to new requests immediately. A running container keeps an attached volume or network from the other environment until it stops. It cannot restart with that resource while access is revoked.

The engine can't reliably distinguish a command you type from one an agent runs in the same environment. The `containers/docker` setting under [Access](#access) therefore applies to all programs using the socket there.

- `always` is the default. Programs have the access described above.
- `asks` pauses changes for approval. One approval covers one request. The requesting program can continue working with the container it just created. Other programs need their own approval.
- `never` returns 403 except for `_ping`, `version` and `logins`.

With `asks`, these requests can proceed without a prompt, including `GET` and `HEAD`, `auth`, `wait`, `resize`, `images/create`, `networks/create`, `volumes/create`, starting an approved `exec` and read-only `projects` operations. New operations require approval unless `socket.rs` exempts them.

The engine checks each request even on an existing connection. A running container or command continues after a setting changes. Page requests and requests with `X-Cauldron-As` are exempt from this socket setting.

Cauldron uses `X-Cauldron-As: CONTAINER` to apply the container's resource limits to agent tools that run in the editor. Programs inside containers can't supply this header.

An unowned volume labeled `cauldron.shared` is available read-only to every environment. The tools under `/opt/cauldron` use such a volume.

## Environment files

In a Compose file, `./src:/app` mounts a source directory into the app. In Cauldron the source lives on a volume. The engine needs to know where to find `./src` on that volume.

- From a terminal, `cauldron compose` sends the terminal container's ID and working directory. The engine resolves paths as the shell sees them and finds the underlying volume.
- From a volume, the client gives the engine a path relative to the volume root. This works even when no container is running. Absolute paths begin at that root.

Both routes can select the same Compose file. Containers remember its location as a Docker volume path such as `/var/lib/docker/volumes/shop/_data/compose.yaml`. At a volume root the volume name is the default Compose project name. The files or the request can override it.

| Path in a Compose file | What happens |
|---|---|
| `./src`, `../other`, `~/data`, `/work/src` | wci mounts the file or folder from the volume where this path leads. Like Docker, it creates a folder that does not exist |
| `/var/run/docker.sock` | The container gets wci's own socket, with the [limits](#environment-access-limits) of the environment |
| `/etc/localtime`, `/etc/timezone`, read-only | Not mounted, with a warning. The container keeps the time zone of its image |
| Any other path that does not lead into a volume, such as `/proc`, `../other` above the root of the volume, or a folder that belongs to the terminal's image | An error with the file, the line and the path |

The engine resolves `env_file`, `configs`, `secrets`, build contexts and `develop.watch` directories from the same location. The watcher checks for changes every half second. It checks less often if scanning takes longer than 50 ms.

## Cauldron API extensions

Use these endpoints for features Cauldron adds to Docker, including environments, persistent terminals and access prompts. All paths in this section are relative to `/cauldron/v1/`. For example, `GET machine` means `GET /cauldron/v1/machine`. Omit the Docker API version prefix.

| Endpoint | Purpose |
|---|---|
| `machine` | What runs right now: processes, connections and events. See [Runtime statistics](#runtime-statistics) |
| `terminals` | Start and reconnect to [terminal sessions](#terminals). |
| `files` | Read, write and list [files](#files) in volumes, containers and Cauldron Home. |
| `volumes` | `DELETE /cauldron/v1/volumes/NAME?ifEmpty=1` removes only an unused, empty volume. A file or active writer causes status 409. |
| `connect` | A connection with a program in a container. See [Programs in containers](#programs-in-containers) |
| `listen` | A socket in a container where programs connect to the client. See [Programs in containers](#programs-in-containers) |
| `exec` | A signal for a program from Docker's `exec`. See [Programs in containers](#programs-in-containers) |
| `projects` | Check, start, stop and list Compose projects. See [Compose projects](#compose-projects) |
| `environments` | Make dev environments, and open, stop and list them. See [Environments](#environments) |
| `look` | What an image needs, also before it is pulled. See [Standalone containers](#standalone-containers) |
| `runs` | Run a container without an environment. See [Standalone containers](#standalone-containers) |
| `build` | Build an image from files in a container or a volume. See [Builds](#builds) |
| `logins` | Logins, keys, variables and files that belong to the person, and which environment may use them. See [Logins](#logins) |
| `access` | What an environment may use besides what belongs to it, and what was refused. See [Access](#access) |
| `network` | Whether cauldron-bridge is connected, and what containers could not reach. See [Bridge status and port forwarding](#bridge-status-and-port-forwarding) |
| `http` | A whole HTTP connection over the message channel. See [Client connections](#client-connections) |

The [router](../core/crates/wci-core/src/router.rs) handles built-in routes such as `files` and `terminals`. The [web engine](../core/crates/web/src/lib.rs) registers `projects`, `environments`, `runs` and `network` with `Engine::extend(name, part)`. Each registered part implements `Extension`. It can call Docker's API through `Engine::call` without HTTP.

Clients that also support Docker Engine must handle missing Cauldron routes. An absent endpoint returns 404. A request that requires an unsupported runtime operation returns 501 and names the missing operation.

The TypeScript client [`CauldronClient`](../extension/api-client/src/cauldron.ts) uses the types in [`cauldron-types.ts`](../extension/api-client/src/cauldron-types.ts), [`project-types.ts`](../extension/api-client/src/project-types.ts) and adjacent files. The [Rust types](../core/crates/api/src/lib.rs) live in `core/crates/api/src`. Names are in camel case, times are milliseconds since 1970, and sizes are bytes. Errors have Docker's format.

An exit code such as 137 alone can be hard to interpret. To see why a container stopped, check `State.EndedBy` in its details or `EndedBy` in the list. The value `user` means a user stopped the container. The value `engine` means it ended with wci, for example when the owning page closed. If the program exited on its own, the field is absent.

To tell whether a request is still in progress, check `State.Doing` in the details or `Doing` in the list. For example, a container can still appear as `running` for ten seconds after you request a stop. During that interval, `Doing` is `stopping`. The other possible values are `starting` and `restarting`. The field disappears when the operation finishes.

To receive a notification when an operation begins or ends, including a failed start, filter events for type `cauldron` and look for action `doing`. Clients such as `docker events` that don't request this type still receive the usual Docker events.

### Container updates and repairs

To change a standalone container's variables or published ports while keeping its files, send `POST containers/NAME/change`. The body `{"Env": [...], "PortBindings": {...}}` supplies the complete set of overrides using the Docker create format. Variables inherited from the image remain in effect.

- The engine checks for port conflicts before stopping anything. A running container restarts. A stopped container stays stopped. Its ID, files, anonymous volumes, networks and labels stay the same.
- Until the new settings have worked for ten seconds or the program exits with code 0, `Changed` lists the affected names without their values. `POST containers/NAME/change/back` restores the previous settings.
- If the engine shuts down during a restart, one container with the new values remains. The usual restart rules apply.
- Compose and development containers take their settings from files. The engine refuses changes to those containers and to `--rm` containers. Programs in environments can't send either request.

To recover [damaged files](machine.md#file-damage-and-recovery) in a stopped container, send `POST containers/NAME/repair`. It returns `{"found": TEXT}` and saves that report in `cauldron.rescued`. The label `cauldron.rescued.names` lists `incomplete PATH`, `missing PATH` or `uncertain PATH` for each affected file. An entry `changes FROM TO FILES` identifies a gap and the maximum number of new files it might contain. Unknown start times use `0001-01-01T00:00:00Z`.

For a volume, `docker volume create --opt rescue=NAME NAME` repairs it in place. Both operations leave the container stopped. Review the report before starting it again.

### Runtime statistics

`GET machine` returns a snapshot of the running system. The live network view, statistics and process lists use this snapshot.

| Parameter | Meaning |
|---|---|
| `stream=1` | Send a snapshot now and another at each interval, one JSON object per line. |
| `interval` | Time between snapshots in milliseconds, from 50 to 10000. Defaults to 250. |

Each line describes the whole system at one point in time. A client can start reading at any line.

| Field | Contents |
|---|---|
| `time`, `cpus`, `memory` | Snapshot time, number of available CPUs, and memory `used` and `total`. |
| `space` | The engine returns `null` before the first disk measurement, then a [disk usage object](#disk-capacity-and-limits) with sizes in bytes and a `place` field. |
| `programs` | `running` counts programs plus one slot per container. `most` is the browser's slot limit. If `isLost` is true, the browser has stopped granting slots to this tab. Open a new Cauldron tab to start programs. `reserved` includes unused space in allocated memories. `limit` appears only when the browser caps that total, as Chromium does on Linux. |
| `refusals` | Failed memory allocations, oldest first. Omitted when empty. See [memory refusals](#memory-refusals). |
| `pulls` | Active image downloads, oldest first. Each entry gives the `image` and byte counts `done` and `total`, excluding layers already present. `by` is the requesting container ID or null for a user or page request. Omitted when empty. |
| `containers` | ID, CPU time and memory for each running container, as in `docker stats`. Its `reserved` value is its share of `programs.reserved`. |
| `processes` | Container, `pid` and `parent` as seen inside that container, name, command, user, state, threads, start time, listening ports, memory and `cpu` time in milliseconds since the process started. |
| `connections` | TCP, UDP and Unix sockets with two endpoints. |
| `events` | Process events (`fork`, `exec` and `exit`) since the previous snapshot. Empty in the first snapshot. |
| `missed` | Number of new events and closed connections omitted from this snapshot. Usually zero. |

#### Memory refusals

To find out whether a memory limit prevented a container from starting, look for its ID in `refusals`. Each entry identifies the `container`, the time `at` and the kind of failure in `what`. Restarting the container clears its entries.

- `start` means there wasn't enough memory to start the container.
- `program` means a running program received `ENOMEM`. It can continue if it handles the error. The fields `pid` and `program` identify the caller, and `asked` gives the requested byte count. For a failed process creation, the caller is the parent and `asked` is absent.

#### Reading successive snapshots

Counters are cumulative. To calculate a rate, divide the difference between two readings by the elapsed time. This also works when you skip a reading.

A short-lived process can start and exit between snapshots. Its events still appear in the next snapshot. Likewise, a connection that opens and closes between snapshots appears once with `closed` set. Each snapshot keeps up to the latest 1,000 events and 1,000 closed connections. Check `missed` for omissions.

- **Process changes.** The process list and events describe the same instant (`time`). A new process has a `fork` event matching its `started` timestamp. A process that ended since the previous update has an `exit` event.
- **Connections.** The `client` opens the connection to the `server`. An endpoint outside all containers has `container: null` and the name the program looked up. `published` is the outside port, including for requests from Preview. If the connection failed, `error` gives the reason, such as `ECONNREFUSED`.
- **Route.** `through` identifies requests the browser fetched (`scry`) or the bridge carried (`cauldron-bridge`), including incoming connections to published ports. It is null for internal traffic, direct Preview requests and connections the runtime blocked.
- **UDP.** The runtime groups datagrams between two ports from the first packet until 30 seconds after the last. This includes DNS requests to `127.0.0.11`. It excludes pings.
- `sent` and `received` are the bytes from the client to the server and back. `sentAt` and `receivedAt` say when each direction last carried something. With these times, the live view can show a request on its way through several containers in the right order, although all of it happened within one interval.

### CPU and memory limits

All three methods on `/cauldron/v1/machine/limits` require a client acting outside any container or environment, such as [Cauldron Settings](using/settings.md#limiting-resources). Requests from a container, including the bundled terminal, return 403 even for `GET`.

`GET machine/limits` returns `cpus`, `memory` in bytes and `configured`. When `configured` is false, these values describe the initial machine without a shared budget.

`DELETE machine/limits` removes the saved CPU and memory budget and returns the initial values with `configured` false. Individual container limits stay in effect.

`POST machine/limits` takes and returns `cpus` (1 to 4) and `memory` in bytes (1024 to 4096 whole MiB). Applying even the initial values enables both limits. A reduction below current memory use returns status 409 and leaves both values unchanged.

### Disk capacity and limits

The disk follows host capacity by default. `POST machine` with `{"space":{"size":BYTES}}` sets a limit of at least 1 GB. A request below current use returns 409. `{"resetDiskSize":true}` removes the limit in a separate request. Both operations return the new `space` without moving data. Only a person can change this setting.

`{"saveAgain": true}` writes what containers have open to new files, after the browser has deleted the old ones (see `deletion`), and also returns the new `space`. If there is no room for all of it, nothing changes. If nothing was deleted, it does nothing.

| Field of `space` | Contents |
|---|---|
| `configured` | True for a chosen disk size, false for host capacity. Older engines omit it |
| `size` | How large the disk is. When `used` reaches it, programs, pulls and builds get "No space left on device" |
| `used` | What all files need, in blocks of 4 KB. What was deleted does not count from then on |
| `free` | How much can still be written: what is left of `size`, or less if the browser would not take that much |
| `onDisk` | Size of the files on your computer, including space reserved for future data. This can exceed `used`. |
| `most` | Estimated current usage plus the space the browser can still allocate, or null if unknown. The engine accepts a larger size, but `free` reflects the actual constraint. |
| `raisedFrom` | Legacy default for older engines that raised the initial size. Null in host-managed and explicit modes |
| `isDiskFull` | The computer ran out of disk space during an operation and is still full. |
| `deletion` | Null, or the browser has deleted everything while the page is open. `at` is when that was noticed. `saved` is null as long as what containers have open can only be read, and `fsync` fails. After that, it has the names of what is saved again: `volume-NAME` and `container-ID` |
| `isKept` | Whether the browser has promised to keep everything |
| `place` | Every measured `space` object includes `place`. Its value is `disk`, `memory` in a private window, or `unsure` when the storage checks disagree. |

For compatibility with older responses, the [TypeScript client](../extension/api-client/src/cauldron-types.ts) also accepts a missing `space` or `place` field.

### Storage usage

`GET kept` lists storage usage for the page, including Cauldron data that `docker system df` omits. Environments cannot issue this request.

| Field on a stored item | Meaning |
|---|---|
| `kind`, `id`, `names`, `project` | Identify a `container`, `image`, `volume` or `build` and its environment. Other categories cover `home` (personal files), `moments`, `programs` (translated code), `engine` (records and logs) and `other` (unclassified data). |
| `size` | Disk bytes excluding layers, or null if unknown. |
| `layers` | Digests of the item's layers. The response's top-level `layers` field lists each digest's size once. |
| `neededBy`, `isBusy` | Containers that depend on the item, including stopped containers, and whether the item is in use now. |
| `lastUsed` | When a container using this image or volume last started or ended. For images, pulling, building and starting a build from the image also count. Null if unknown. |
| `lastUser` | Last container to use an image or volume, including the `image` and `project` names at the time. This record survives container removal. Null if unknown. |
| `returns` | How to recover the item. Values are `pull`, `build`, `byItself` and `never`. Unknown recovery options default to `never`. |
| `isCache` | Marks an environment's `~/.cache`. You can clear its files while the container runs, even if `neededBy` lists a user. |
| `isOurs` | Marks items that belong to Cauldron itself. |

To estimate how much space removing an item would free, add its `size` to the size of any layers it alone uses. The client's `freedWithout` computes that estimate. Remove items by name if you want to delete only the entries you reviewed. A prune can also remove items created since you read the list.

Check `returns` before removing an image. A value of `pull` means Cauldron has a digest for an image from a remote registry. That registry might require a login or no longer have the image.

To clear cached translations, send `DELETE kept/programs`. Running programs continue. The next launch may be slower while Cauldron translates the code again.

Use the storage totals from the same `GET kept` response when comparing items.

- `used` measures disk use on the same basis as the individual sizes. A separate `GET machine` request can return a measurement up to ten seconds older.
- `total` is the combined length of the files on disk, corresponding to `space.onDisk`. It can exceed the sum of item sizes because the files contain free space and the runtime keeps a [reserve](machine.md#disk-usage-and-limits) for a full disk.

Generated passwords stay with the data. A database initialized with a generated password still expects that password when you reuse its volume. `GET kept/passwords` returns those values by volume, for example `{"shop_data": {"DB_PASSWORD": "amber-kelp-otter-5842"}}`. Programs in environments can't request them.

- The first generated password follows the volume across renames and survives removal of the container or environment. Removing the volume deletes it.
- When reusing data, the engine asks for a required file first. If a variable still has no value, the engine restores the stored password to `.env` and reports the variable name. It records new passwords only for empty volumes because existing databases may use unknown passwords.

The client tells the engine which passwords it generated. Leave user-entered values out of `madeUp`. The engine relies on this field to decide which values to keep with the volume.

- For a new Compose service, supply the password where the Compose file expects it. For example, the [editor](../desktop/src/views/run/stack-page.tsx) writes the value to the environment's `.env` file before opening the environment. It also sends `madeUp` in `POST environments/open` as a map of variable names to generated values, such as `{"DB_PASSWORD": "…"}`. This records the password for reuse with new data volumes. The service still needs its configuration to supply the value on first start.
- When answering a pending run or retrying an [exited standalone container](#standalone-containers), send the values in `variables` in `POST runs/answer`. Here `madeUp` is a list of names, such as `["DB_PASSWORD"]`. The `cauldron.made-up` label records those names separated by commas. The engine reads the values from the container's variables.

The engine keeps generated password values out of labels and events. A client authorized to retrieve them can also read the data. The editor can store user-entered values separately in [Logins and Secrets](logins.md) or the [environment's `.env` file](using/compose.md#run-your-own-file).

### Terminals

Use Cauldron's terminal endpoints when a client needs to reconnect to a running shell. As long as the engine, container and session stay running, disconnecting a client leaves the terminal's screen and process intact. Another client can attach later, and several clients can share the screen. A Docker `exec` session streams output only to its original connection.

Deleting a terminal session ends its process. On the website, closing the [tab that runs the engine](how-it-works/workspace.md#web-tabs) interrupts programs in all connected tabs. Choose [Suspend](using/saving.md#suspending-and-resuming) before closing that tab to save a checkpoint.

| Request | Purpose |
|---|---|
| `POST terminals` | Prepare a command with `{"container": "shop-dev", "exec": {...}, "labels": {"name": "Shell"}}`. The response contains `Id`. Use Docker's `exec` options. Client labels can occupy up to 16 KB. Set `history` in bytes for scrollback (1 MB by default, 4 MB maximum). |
| `POST terminals/{id}/attach?h=24&w=80` | Open a two-way stream with status 101. The first attachment starts the program. Optional dimensions resize the terminal. |
| `GET terminals` | List sessions oldest first. With `stream=1`, receive the complete list as one JSON line immediately and after each change. |
| `POST terminals/{id}` | Change a label or remove it with null, for example `{"labels": {"name": "Tests", "color": null}}`. |
| `DELETE terminals/{id}` | Close the session. The engine sends SIGHUP, then SIGKILL after five seconds if necessary. It responds after the program ends. |

**Reconnecting a terminal.** The ID also works with Docker's `exec/{id}/resize` and `exec/{id}/json`.

- **First update.** The engine sends text and control sequences that reconstruct the screen on an empty terminal of the same size. This includes scrollback, colors, cursor, title and active modes. Replaying the screen doesn't trigger queries or ring the bell. Live program output follows.
- Terminal queries such as a cursor position request need one reply. The client that most recently sent keyboard input answers. The engine replies when no client is attached.
- **Slow clients.** After 256 KB of unread output, the engine waits up to one second, then sends a fresh screen in place of the missed output.
- **Exit.** When the program exits, the connection closes. The list keeps the last screen and `exitCode` for five minutes. If startup fails, `attach` returns the reason.
- **Limits.** Up to 128 programs can run in these terminals.

Coding agents can report `status` with the [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status) (OSC 7501). The `state` is `idle`, `working`, `blocked`, `done` or `error`. For a blocked program, `kind` gives the reason (`permission`, `question` or `auth`). The fields `since` and `began` mark the start of the current state and the start of work, in milliseconds since 1970. Display the program's strings, including `title`, as plain text.

### Restarts after a reload

A client reconnecting to a running engine sees the existing containers. Reloading the [web tab that owns the engine](how-it-works/workspace.md#web-tabs) interrupts programs across connected tabs. The [browser extension](how-it-works/workspace.md#browser-extension) can keep the engine running after the editor tab closes.

On a fresh start, wci applies the restart policies and brings back open [environments](#environments) and containers marked [`comesBack`](#standalone-containers). [Resume](using/saving.md#suspending-and-resuming) can instead continue programs from a compatible checkpoint.

- **Process cleanup.** An abrupt shutdown gives programs no guarantee of SIGTERM or time to remove lock files. [Write durability](machine.md#file-storage-and-write-durability) depends on when the data reached storage. Stop the container first if its program needs to shut down cleanly.
- **Process IDs.** The first process starts as PID 1. wci initializes the container's PID counter to a value from 300 to 30,299. The kernel increments it before assigning the next number, so the next ID ranges from 301 to 30,300. This reduces the chance of reusing a PID from a stale lock file.
- **Repeated failures.** After two consecutive unexpected shutdowns during automatic restarts, wci skips automatic restarts once. It checks every ten seconds whether startup has finished before clearing the counter. Affected containers report *stays off, because Cauldron broke twice right after starting it* in `State.Error` until started again.
- **Clean shutdowns.** Cauldron records a clean close on `pagehide`. An engine crash or browser termination can leave no record. A manual reload can still count as clean if the engine has stopped responding.

### Saved states and recovery

Use [Suspend and Resume](saving.md#suspend-and-resume) to continue running programs from a compatible local checkpoint. [Backup and restore](saving.md#backup-and-restore) saves files and settings in a downloadable archive. The archive excludes running processes and local checkpoints.

The runtime has [internal snapshots](machine.md#saving-and-restoring-machine-state). In the web app and browser extension, wci returns 404 when the editor requests `GET /cauldron/v1/state`. The CLI's `moment-*` commands are unavailable on this engine.

### Bridge status and port forwarding

Publishing a port inside Cauldron and opening it on your computer are separate operations. The [bridge](installation/bridge.md) handles the second one. For example, if nginx starts but `localhost:8080` fails on your computer, check `GET network` to see whether the bridge actually opened that port. See [networking](networking.md) for outgoing connections.

| Request | Purpose |
|---|---|
| `GET network` | Read the bridge state, TCP ports and refused connections. With `stream=1` the engine sends the full state as one JSON line now and again after each change. |
| `POST network` | Connect with `{"bridge": {"token": "..."}}`. Use `url` to override `ws://127.0.0.1:22853/`. Select the local server's bridge with `{"bridge": {}}` or disconnect with `{"bridge": null}`. A runtime without bridge support returns 501. |
| `POST network/open` | Request a forward with `{"container": "ID", "port": 5432}`. The response gives the outside number, such as `{"hostPort": 5432}`. The request survives restarts and becomes active when a program listens. The limit is 100 saved forwards. Further requests return 409. |
| `POST network/close` | Cancel the saved forward using the same container and port. |

**Check the connection.** `POST network` returns before the connection completes. Follow `GET network` for the result.

- `origin` is the page address the bridge must allow with `--origin`, or null outside a browser. `own` indicates whether the page server started a bridge.
- `bridge` is null when disabled. Otherwise its `status` is `connecting`, `on` or `off`. If off, check `problem` (such as `unreachable` or `wrongToken`) and the explanation in `message`.
- By default the local page server supplies its own bridge and token. In that case `bridge.own` is true and `bridge.url` is null. The engine remembers an override, including a decision to disconnect. It saves the address and token for reconnection and omits the token from responses.

**Find the port.** Each entry in `ports` gives the `container`, its internal `port` and the outside `hostPort`. The numbers may differ if the caller chose another number or two containers need the same one. `openedBy` identifies the source of a mapping.

| Value | Meaning |
|---|---|
| `settings` | Published in the container configuration. The program may still be starting. |
| `request` | Requested through `network/open`. Appears while a program listens. |
| `program` | Automatically forwarded for a listener in a development container. Appears while it listens. |

`requested` lists saved forwards by `container` and `port` even without a listener. `unsaved: true` indicates that the runtime failed to save a change and couldn't undo it.

**Check desktop access.** `onThisPc` is `open` when the bridge is listening and `inUse` when another program holds the port. `off` can mean the bridge is disconnected or lacks permission to bind. A [full local build](networking.md#app-previews) supports Preview in all three cases. A static site or browser extension needs a connected bridge, `onThisPc: "open"` and no matching TCP `portInUse` refusal.

**Diagnose a refusal.** `refused` lists current publishing failures plus the last 100 other refusals, oldest first. Connecting the bridge clears those other refusals. Match `container`, host `port` and `protocol`. A UDP refusal doesn't block Preview. Read `message` and `advice` for the cause and suggested fix. A `portInUse` entry can indicate a busy port or insufficient permission. A `noNetwork` refusal clears when the browser reports connectivity again.

Docker's `start`, `restart` and `containers/json` responses also include reported binding failures in `x-cauldron-warnings` as a JSON array of messages. A disconnected bridge alone produces no warning.

### Files

The editor can read and edit files even when a container is stopped. Choose which file system the absolute path belongs to with `container=ID`, `volume=NAME` or `host=1` for [Cauldron Home](#host-files).

| Request | Purpose |
|---|---|
| `GET files?container=ID&path=/etc` | List the entries in `/etc`. |
| `GET files/stat?container=ID&path=/a.txt` | Return a single entry. With `follow=1`, return the target of a symbolic link and its fully resolved `path`. |
| `GET files/content?volume=NAME&path=/a.txt` | Read the contents of a file. |
| `POST files/content?...` | Write [uploaded bytes](#uploads) to a file. An existing file keeps its permissions. For a new file, set the mode with a parameter such as `mode=600`. The default is 644. |
| `POST files/archive?...` | Unpack an [uploaded tar archive](#uploads), optionally compressed with gzip, into an existing folder. The folder's owner owns the extracted files. |
| `POST files/folder?...` | Create the folder and its parents. Succeeds if the folder already exists. |
| `POST files/move?...&to=/b.txt` | Renames as on Linux. With `overwrite=0`, an existing destination gives 409. With `overwrite=1` a nonempty folder can also be replaced. Explicit replacement of the same file gives 400 |
| `POST files/copy?...&toVolume=NAME&to=/b` | Copies a file or folder, also to `toContainer`, `toVolume` or `toHost=1`. Permissions, links and dates stay. Names inside folders and link targets keep their original bytes, even outside UTF-8. A copy inherits the owner of the destination folder. With `overwrite=1` a complete copy replaces the old one, otherwise an existing name gives 409. With `move=1` the source goes only after the copy is checked. Replacing the source itself gives 400 |
| `POST files/merge?...&toHost=1&to=/b&suffix=old` | Copy missing files into the destination. When contents conflict, keep both versions and name the incoming copy `NAME.old`. The reply gives a `copied` count and lists renamed entries in `beside`. Repeating the merge makes no further changes. |
| `GET files/archive?...` | A file, or a folder with everything in it, as a tar archive |
| `DELETE files?...` | Removes a file, or a folder with everything in it. With `checkMounts=1`, returns 409 before removal if the entry or a child is mounted. Editor moves and replacements also check the entries they would remove |
| `GET files/changes?volume=NAME` | Stream directory changes as JSON lines until the client disconnects. |

`files/content` follows links for both reads and writes. A relative target starts in the folder that contains the link. In the target, `..` goes up one folder after following any earlier links.

Mount checks use the selected container's view. A volume opened on its own has no mounts inside it.
If the machine cannot check a container, the editor operation fails before staging a copy.
Each rename and removal checks its own view again. If a mount blocks source removal after a replacement, the error gives the name holding the old destination.
If the result of an exchange is uncertain, inspect both names in the error before retrying.

Status 404 means that there is no such file or container. If a file is in the way of a folder or the other way round, the status is 409.

#### Watching files for changes

Use `GET files/changes` to keep a file browser up to date. Open the stream first, wait for the initial line with no changes, then list the folders. This order lets you catch changes made while you're building the initial view.

By default, the stream tells you which directories to refresh. For example, `{"paths": ["/src", "/"]}` means an entry directly inside each directory was created, removed, renamed or edited. The stream omits writes through memory mappings. Updates are at least 150 ms apart.

Baba Yaga combines reports from the watched file systems. Each mount can report up to 100 changed directories, so a single update can contain more than 100 paths. If any mount exceeds its limit, the client receives `{"paths": null}` and should refresh the entire view.

For individual file changes, request `files=1`. The first line is `{"entries": []}`. A later line might be `{"entries": [{"kind": "added", "path": "/src/a"}]}`.

- `moved` identifies a directory at its destination. Walk that directory using your own exclusion rules. Renaming a regular file can produce `deleted` at the old path and `added` or `changed` at the new one.
- A batch holds up to 16,384 entries. If it overflows, rescan the tree. The engine still reports deleted names in `{"entries": null, "deleted": […]}` unless there are more than 16,384 deletions. In that case, it sends only `{"entries": null}`.

With `container=ID`, the paths match the container's view, including mounted volumes. In-memory paths such as `/proc` and `tmpfs` mounts are excluded.

If the container's mounts change, the [files worker](machine.md#engine-access-to-container-and-volume-files) can interrupt the watch. Open a new stream, wait for its first line and rescan the tree. Removing the container or volume or restoring a runtime snapshot also ends the stream.

### Programs in containers

A debugger in the editor can reach a program inside a container without publishing its port. For example, `POST connect?container=ID&port=9229` with `upgrade` connects to a listener on `127.0.0.1` or all container addresses. The program sees a local client. Both sides then exchange raw bytes. A missing listener returns 502 with `code` set to `ECONNREFUSED`. A stopped container returns 409.

A debugger can also wait for a program to connect to it. For a Unix socket, send `POST listen?container=ID&path=/tmp/editor.sock` to a running container. The response streams one JSON line per event. The listener stays open until the client or container closes it.

- **Readiness.** The first line, for example `{"path": "/tmp/editor.sock"}`, means programs can connect. The listener replaces an existing socket there. Another type of file causes an error.
- **Accepting a connection.** A line such as `{"connection": 7}` identifies a new connection. Claim it once with `POST connect?container=ID&connection=7` and `upgrade`. When the listener stream ends, claimed connections stay open and unclaimed ones close.
- **Socket permissions.** The container user, or the user specified by `user` (such as `node` or `1000:1000`), can connect. Root always can.
- **TCP.** Use `port=0` in place of `path` to listen on a free port on `127.0.0.1`. The first line reports the port, for example `{"port": 32768}`. A specific port that's already taken returns 409 with `EADDRINUSE`. Every program in this container can connect. Other containers sharing its network cannot. This listener stays inside the container, even in a development environment.

`POST exec/ID/kill?signal=SIGINT` sends a signal to a program from Docker's `exec`. Docker has no request for this. Without `signal`, it is SIGTERM, as for the command `kill`. If the program does not run, the status is 409.

### Uploads

To upload a file, set `upgrade` on the `request` message. The message itself can contain only JSON. Stream the file bytes as input on the resulting connection. When input ends, the server returns JSON and closes the stream. Check that body for errors such as `{"error": "There is no space left"}` because the server has already sent status 200.

### Compose projects

A Compose project is the set of services and resources managed together by Compose. It can run inside a Cauldron environment or on its own. The editor and `cauldron compose` both ask wci to read the Compose files and run the services. For example, `docker compose up` corresponds to `POST projects/up`. Supply flags in the JSON body in camel case. The engine follows Docker Compose naming, labels, network aliases, defaults and messages.

```json
{"project": {"container": "3f1c9e", "folder": "/work/shop", "profiles": ["debug"], "environment": {"TAG": "2"}},
 "services": ["web"], "detach": true, "forceRecreate": true}
```

The `project` field tells wci where to find the [Compose files](#environment-files). It also holds options shared across commands, including `files`, `directory`, `name`, `profiles`, `envFiles` and the shell variables in `environment`.

To stop an existing Compose project, send `{"project": {"name": "shop"}}` as the body of `POST projects/stop`. The same body works for `POST projects/logs` and `POST projects/down`. To stop the entire Cauldron environment, use [`POST environments/stop`](#managing-an-environment) with `{"name": "shop"}`.

Use `contents` to override files for one request. The editor uses it to check unsaved edits. The CLI uses the filename `-` for a Compose file read from standard input.

Clients can pass registry credentials in `X-Registry-Config`, just as for Docker's `build`. Base64-encode a JSON object such as `{"registry.example.com": {"username": "me", "password": "..."}}`. For Docker Hub, use `https://index.docker.io/v1/` as the key. The engine sends each account only to its registry and discards the credentials after the command.

| Request | Answer |
|---|---|
| `GET projects` | List Compose projects with their containers. With `stream=1`, send the full list now and after each change, one list per line. |
| `POST projects/check` | Validate the files and return a service outline and problems with line, column and field. The editor uses this while you type. Times out after 5 seconds with status 504. |
| `POST projects/config` | Return the normalized Compose configuration as YAML or JSON. |
| `POST projects/ps`, `images`, `volumes`, `top`, `port` | Return structured results for the corresponding Compose command. |
| `POST projects/logs` | Stream the `log`, `container` and `end` events described under [operations](#operations). The stream ends when output finishes or the client disconnects. |
| `POST projects/events` | Stream container events as JSON lines until the client disconnects. |
| `POST projects/exec` | Prepare a command and return its ID. Start it with Docker's `exec/{id}/start`. |
| `POST projects/create`, `up`, `start`, `stop`, `restart`, `pause`, `unpause`, `kill`, `rm`, `down`, `scale`, `pull`, `build`, `run`, `wait`, `watch` | An [operation](#operations) |

For `attach`, `cp`, `stats`, `commit` and `export`, use `ps` to find the container, then call Docker's API directly.

If the Compose files are invalid, the engine returns 400 before making any changes. Use `message` for a terminal. It includes the filenames and uses Docker Compose's wording. In an editor, use `problems` to highlight the locations, as for `check`.

Operations report warnings as events. The `check` and `config` responses include warnings in the body. Other responses, including errors, put them in the `X-Cauldron-Warnings` header as a JSON array of strings.

#### Operations

A command such as `up` can spend time pulling images and starting services. To follow its progress, read the response one JSON line at a time. The first event (`operation`) identifies the operation. The last (`end`) gives its exit code.

The engine keeps the operation running if a client disconnects. To resume watching it, use the ID from the first event. Another client can follow the same operation.

| Request | Purpose |
|---|---|
| `GET projects/operations` | List running and recently completed operations. |
| `GET projects/operations/{id}` | Replay earlier events, then stream new ones. Set `tail` to limit the initial lines of output per container. |
| `POST projects/operations/{id}/interrupt` | Interrupt the operation as Ctrl+C would. For an attached `up`, the first interrupt asks containers to stop and a second kills them. Output continues until the containers stop. |
| `POST projects/operations/{id}/answer` | Answer a pending question, for example `{"question": 1, "yes": true}`. |

Between `operation` and `end`, the stream can carry updates for several services at once.

| Event | Meaning |
|---|---|
| `progress` | A status change, for example `Container shop-web-1`, `Creating`, `working`. Update the same display line for events with the same `id`. Image layers identify their `parent`. |
| `build` | One line from `POST /cauldron/v1/build` for a `service`. Concurrent builds prefix step names with the service, as in `[web 2/4] RUN make`. Use `now` to display the current step, its start time and its latest output line. |
| `message` | A Compose log message, for example a warning about an unset variable. |
| `question` | The operation waits for an answer. The engine asks only when the request includes `ask`. Otherwise it uses the default answer, or yes if the request includes `yes`. |
| `answer` | A client has answered the question. Other clients can dismiss their prompts. |
| `attach`, `log`, `container` | Container output and lifecycle changes. A `log` named `#watch` without a `container` describes file changes handled by `watch` or `up` with `watch`. |
| `ready` | For `run`, the client can now attach to the container and start it through Docker's API. With `detach`, the engine has already started it. |

#### How Compose operations interact

By default, `up` downloads and builds all images before creating containers. If a running container needs replacement, the engine checks that the replacement can use its ports first. A conflict leaves the original running and reports `"isKept": true` in its event. Docker Compose can remove the original before discovering the conflict.

- With `early` and `detach`, a service can start as soon as its own image and dependencies are ready. If another image fails to download, running services keep running.
- `patience` gives an unhealthy container a grace period in seconds from startup. Without it, dependent services give up as soon as the container reports unhealthy. Development environments allow five minutes for slow starts such as database initialization.
- Without `detach`, `up` streams output until all its containers stop. It reads the logs, so a slow reader doesn't block the program or other clients. The `wait` command reports each container's exit in a `message` event.

The engine applies changes from `up`, `create`, `start`, `restart`, `scale` and `run` one at a time per Compose project. The next change can start once the previous operation is only streaming output or waiting for the `run` client.

- `stop`, `kill`, `down` and `rm` with `stop` take effect immediately. When applied to the whole project, they interrupt an `up` that is still creating or starting containers.
- Targeting individual services leaves `up` running. So do `pull`, `pause`, `unpause` and `wait`.
- **Watching files.** Only one `watch` runs per Compose project. A normal watch stops copying files when its last reader disconnects. An `up` operation continues even if its watch ends. Use `"stays": true` for a background watch that continues until the containers stop. A new background watch replaces the old one. A foreground `watch` temporarily suspends the background watch. Changes after the timestamp in `since` also count.

### Environments

An [environment](using/environments.md) keeps the source files and services for an app together. For example, `shop` stores its files on the `shop` volume. Opening it for development adds the working container `shop-dev`. You can also run just the [Compose services](#running-services-only). The engine identifies the resources by their labels.

| Label | Value |
|---|---|
| `cauldron.environment` | Environment name |
| `cauldron.environment.folder` | Path to the source folder in the container |
| `cauldron.environment.source` | Source description as JSON |
| `cauldron.environment.configuration` | Configuration file relative to the environment folder |

Removing `shop-dev` with `docker rm` leaves the environment and its files in the list. The container stays gone until you reopen the environment. Removing the volume as well removes the environment. Before the first files arrive the engine can track an environment by its list entry alone.

#### Managing an environment

For a typical client, the sequence is `create`, follow [startup progress](#environment-startup-events), then `stop` when the user finishes work. Use `open` to come back to the same files, or to retry a failed step. Paths below use the [Cauldron API prefix](#cauldron-api-extensions).

| Request | Answer |
|---|---|
| `GET environments` | List environments. With `stream=1`, receive the complete list as a JSON line immediately and after each change. |
| `GET environments/sources` | List supported source types, currently `["git", "folder", "image", "template", "volume"]`. |
| `GET environments/templates` | List starting points for an empty folder, for example `[{"id": "python-node", "title": "Python and Node.js", …}]`. |
| `POST environments/create` | Create from a [source](#environment-sources), for example `{"from": {"git": "https://github.com/acme/shop"}}`. Use `"filesOnly": true` to fetch and inspect files before `open` or `"runsOnly": true` to run only the [services](#running-services-only). |
| `POST environments/look` | Inspect the [configuration](#running-services-only) before starting anything. Unavailable from within environments. |
| `POST environments/open` | Send `{"name": "shop"}` to fetch missing files, start missing containers and programs, or retry a failed command. See [open options](#open-and-rebuild-options). |
| `POST environments/left` | Check for [retained data](#retained-environment-volumes) from an earlier environment with this name. Unavailable from within environments. |
| `POST environments/stop` | Send `{"name": "shop"}` to stop all containers in the `shop` environment. The next `open` also restarts containers you had started manually in the environment terminal if they were still running. |
| `POST environments/rebuild` | Replace `shop-dev` and any services whose configuration changed. The source files and tools' `~/.cache` survive a normal rebuild. |
| `POST environments/ask` | Ask the user for a requirement such as `{"name": "shop", "need": "~/.npmrc"}`. Returns the updated `state` or 403 on refusal. `shop-dev` gets access immediately. Other containers get it on their next start. The request starts nothing and requires a client outside the environment. |
| `POST environments/rename` | `{"name": "shop", "to": "tea"}` renames volumes and the folder, keeps permissions and removes containers. A running environment gets new containers. `was` contains the previous name. A name conflict returns 400. |
| `POST environments/changes` | Check for [local changes before removal](#checking-for-unsaved-work) with `{"name": "shop"}`. Unavailable from within environments. |
| `POST environments/rm` | Remove containers and networks, including those started from the environment's terminals and other Compose projects started there. [Removal options](#checking-for-unsaved-work) control which files and data to delete. |
| `GET environments/operations`, … | Follow progress and results as for [Compose operations](#operations). |

##### Open and rebuild options

- To update only selected services from the latest files and start what waits for them, send `"containers": ["api"]` to `open`. Use `"work": true` to add a development container to a services-only environment.
- `"take": ["shop_data"]` reclaims selected [retained volumes](#retained-environment-volumes) before startup. `madeUp` holds [generated passwords](#storage-usage) that stay with the data, such as `{"DB_PASSWORD": "…"}`.
- The engine waits for a replacement image before removing the old development container. During `open` and `rebuild`, it removes locally built images once a newer image takes the name and no container uses the old one. With `noCache`, the engine checks the base image again, skips cached build steps and starts with an empty tools cache.

##### Checking for unsaved work

Check `environments/changes` before deleting files. The result includes new and changed files, collapsed ignored entries, unpushed commits and stashes. `otherChanged` can flag a changed folder copy without newer timestamps. The engine returns checksums `namesSum` and `allSum` for the full list, or `unknown` with a reason if the check failed.

By default, `rm` keeps the files and data. **`"volumes": true` deletes both.** To remove source files while [keeping service data](#retained-environment-volumes), pass `"files": true` without `"volumes": true`.

Only that last combination accepts `"seen": {"sum": "…", "namesOnly": false}`. The engine stops the containers, checks the files again and refuses removal if the files changed or the check failed. It then tries to restart the containers. Check `restartErrors` on the error `step` for failures. Passing `seen` with other removal options returns 400.

#### Environment sources

The `from` field in `create` tells the engine where to get the initial files.

| Source | The files |
|---|---|
| `git` and optional `branch` | The engine uses a temporary container to clone into a new volume. A GitHub or GitLab URL can point to a branch, pull request or folder. A folder URL or `path` opens that subdirectory, such as `/workspaces/shop/samples/web`. The rest of the repository stays on the volume. |
| `image` | Start with an empty folder or copy the image's working directory into the volume if it contains files. |
| `volume` | Use the files already on that volume. |
| `template` | Start with an empty folder and tools for the selected language or combination, such as `python-node`. Use `terminal` for **Linux (built in)** or `linux` for Debian with Git. |
| `folder` | The client supplies the files. After `create` returns an empty volume, upload a tar archive to `POST files/archive?volume=shop&path=/` and call `open`. The folder name is for display only. |

**How the engine chooses services and tools.** The engine examines the files before building the development container.

- **Services.** The engine starts the Compose project alongside `shop-dev` and joins `shop-dev` to the same networks. That lets your terminal reach a database by its service name, such as `db`.
- **Compose names.** From the environment folder, `docker compose` uses that Compose project unless you supply `-p` or `COMPOSE_PROJECT_NAME`. Other folders normally use their own names. Specifying `-p shop` from another folder cannot take over the environment's containers or volumes. If the environment lacks a Compose file, an older installation's assignment of its name to another folder still stands.
- **Language tools.** The engine checks service build images, the first Dockerfile stage when there's no Compose file, and files such as `package.json` and `pyproject.toml` at the top level and one folder down. For one language, it selects a matching image, such as `node:22-slim` for `.nvmrc` set to 22. For several languages it builds a combined image. If that fails, it uses the first image and reports why.
- **Multiple Compose folders.** If the root has no tool requirements and at least two subfolders contain Compose files, the engine gives `shop-dev` a Debian image with Git and skips package installation.
- **Packages.** The engine runs setup commands such as `npm ci`, `pnpm install` or `uv sync` in order. A failure leaves `shop-dev` running. The next `open` retries the failed command.
- **Ownership.** When the new container runs as a non-root user, it gives that user ownership of the source files.
- **Updates.** `develop.watch` applies edits to the services automatically.

#### Startup configuration

Use [`.cauldron`](cauldron-file.md) to override automatic choices. It takes precedence over `devcontainer.json`, which in turn takes precedence over inference. Once `setup` succeeds, `start` lists the commands under `run`. Each command's `from` identifies its source file or the image label `devcontainer.metadata`. Older records may omit `from`. The environment's `configuration` can identify a different file.

Missing settings can delay just one service. For example, while the engine asks for a database password, it can open `shop-dev` and run setup. The database and other services that depend on the missing value wait. Their `lacks` fields list missing names. Commands under `run` also wait.

Each `needs` entry names its source in `from` and has one of these states.

| State | Meaning |
|---|---|
| `given` | The value is in `.env`. |
| `default` | A default applies. |
| `allowed` | The user granted access to a stored item. |
| `offered` | The item exists but still needs approval. |
| `skipped` | The user chose to continue without it. |
| `missing` | No value is available. |

The editor shows [one prompt](logins.md#environment-requirements) for all required items. Items marked `isOptional` wait for an explicit `POST environments/ask`. If the engine can't prompt within ten seconds, startup fails with the missing names. In `create`, `open` or `rebuild`, `"ifMissing": "refuse"` fails immediately and `"warn"` proceeds with a warning.

##### Development container settings

When opening a folder with `devcontainer.json`, the engine can use its image, build, features, variables, user, volume mounts and commands for creation and startup. Without an install command it installs no packages. The image's `devcontainer.metadata` label can also supply settings such as the user. Files take precedence over the label. Commands from the image run first.

- **Initialization.** Before creating a development container, the engine runs `initializeCommand` in a separate `debian:stable-slim` container with the environment's files and permissions. A failure produces a message. The command never runs on your computer's host OS.
- **Unsupported settings.** `leftOut` and a message identify ignored options such as desktop settings, screen access and devices. For example, `[{"from": ".devcontainer/devcontainer.json", "parts": ["runArgs --gpus all", "the settings of VS Code"]}]`. The engine applies supported `runArgs` and reports unsupported ones such as `--gpus` and `--network` individually. A missing `--env-file` is allowed.
- **Personal files and variables.** References such as `${localEnv:NAME}` without a default or `source=${localEnv:HOME}/.aws` become optional [requirements](cauldron-file.md#needs-for-variables-and-files). They stay unset or absent until supplied. The engine doesn't read them from your computer. Image labels alone cannot request them. The environment page shows the requirements.
- **Paths.** `workspaceFolder` selects the source directory inside the container, like `working_dir` in `.cauldron`. The engine knows `folder` once the volume exists, or once a container exists for files copied from your computer. `${localWorkspaceFolder}` and related variables refer to it. Mounts can use the environment's files. A value such as `"PATH": "/opt/bin:${containerEnv:PATH}"` incorporates the image's `PATH`.
- **Editor support.** `extensions` lists the VS Code extension IDs recommended by the file, features and image label. The engine leaves installation to the editor. `userEnvProbe` selects which shell startup files supply variables to programs launched outside a shell. The engine probes before setup, and the editor applies the same setting to extensions, tasks and agents. The default is `loginInteractiveShell`.

##### Compose and development containers

`dockerComposeFile` selects the Compose file unless `.cauldron` exists or you're running services only. In those cases the engine uses the Compose file in the environment folder.

The development container replaces the named `service`, as with [`dev.service`](cauldron-file.md#dev-container-settings). It inherits that service's variables, volumes, names and source mount. A mount like `../..:/workspaces` places the source at `/workspaces/NAME`. Services absent from `runServices` that no other service needs get `"starts": "byHand"`.

Check `leftOut` for settings the engine couldn't apply, such as `privileged`, `devices`, host mounts or a command that does more than wait.

##### Features and image problems

**Feature scripts run as root during the build.** Check their full names on the environment page before downloading. A feature such as `ghcr.io/devcontainers/features/node:1` adds tools to the development image. Either `devcontainer.json` or [`dev`](cauldron-file.md#dev-container-settings) can request it.

The engine lists `features` before downloading them and their dependencies. It adds one build step per feature. If one fails, the engine skips dependent features, keeps the others and records the failure in `problem`.

A script can report success even after a failed download. The engine checks the directories each feature adds to `PATH` in `containerEnv`. If none exists, it reports a warning. Check `imageProblem.text` for warnings and build failures, and `detail` for missing directories. Later command failures include the first problem as context. To avoid reusing the same image, the environment page offers a rebuild with `noCache`.

#### Environment startup events

A usable terminal can appear before services finish starting. The [operation stream](#operations) tells a client what is ready and what is still waiting.

- `environment` means the user can start work. It contains the same environment record as the list. Commands and services may still be starting.
- `containers` gives the current rows as soon as files arrive and after each change. `shop-dev` comes first, followed by services in Compose file order. The list endpoint shows the same rows.
- `step` reports progress through `files`, `configuration`, `image`, `containers`, `commands` and `services`. Only necessary steps appear. The last two can overlap. A failed step can have a `reason` such as `login`, `branch` or `network`.

For example, a clone can report `{"step": "files", "status": "working", "text": "Cloning github.com/acme/shop", "current": 40, "total": 100}`.

Each container row has a `state` (`waiting`, `working`, `running`, `done`, `failed` or `stopped`), a description in `text` and a timestamp in `since`. For downloads, `current` and `total` count bytes. `parts` lists layers or build steps and `line` shows the last line of command or build output.

If startup stalls, check `problem` for a description, the end of `output` and a source `range` if available. A missing file such as `.env` appears in `problem.missing` with its `example` from the first list response. Builds, downloads and independent services can continue. Startup resumes when the file appears. If the file is a copy of the example with empty values, save it first. A new operation on the same environment ends this wait.

#### Restarts and retries

- **Reopening.** If startup fails, working containers stay up and `open` retries the rest. Changes continue after a client disconnects. `stop`, `rebuild` and `rm` cancel an operation in progress for that environment. `open` waits for it.
- **Engine restart.** [Previously open environments](#restarts-after-a-reload) resume containers that were running, including those started by hand. The engine continues interrupted creation or opening. The first list request initiates these opens before returning. A stopped or exited `shop-dev` stays off. If the engine fails during recovery, open the environment manually.
- **Stopped development container.** `off` records when (`since`) and why (`stopped`, `ended` with `exitCode`, `memory`, `engine` or `removed`). If a container issued the command, `from` names it. During an operation `off` is null. A service marked `starts: onDemand` or `starts: byHand` waits for a separate trigger. Automatically started services omit `starts`.
- **Progress summary.** `took` measures startup in milliseconds, excluding waits for a file. `text` summarizes the current state, for example `needs .env` or `api: ended with code 1`.
- **Adding services later.** For `image` or `template` sources, a new `compose.yaml` takes effect on the next `open`. Automatic package installation runs only for new containers.
- **Unavailable sources.** If an initial image can't be obtained, the engine keeps nothing. If it can't fetch the files, the list retains `source` without a `volume`. Check `operation.error` and retry `open` with a `login` if needed. Cancelling the clone removes the entry.
- **Naming.** Without `name`, the engine derives a name from the source. If it conflicts with an environment, Compose project, volume or container such as `shop` or `shop-dev`, the engine adds a number and sends a `message`. The first event contains the final name.
- **Access and lifetime.** The development container gets a Docker socket limited to [its own environment](#environment-access-limits) by default. The `dev` section in `.cauldron` can mount only that environment's files and volumes. `stop` and `rm` also apply to containers started from the environment terminal.

#### Running services only

To start an app without opening a development container, set `"runsOnly": true` in `create` with `git` or `folder`. The environment has the usual file volume, list entry and operations. The engine skips `shop-dev`, package installation and the `dev` section of `.cauldron`. The list includes `runsOnly`.

To add a development container to an environment named `shop`, send `{"name":"shop","work":true}` as a separate `POST environments/open` request. If the name `shop-dev` is taken, the engine returns 400 and the environment continues to run services only.

Keep service selection and volume changes separate from that request. A nonempty `containers` list selects services to start and skips `work`. The engine processes `madeUp` and `take` before checking the development container's name, so those changes can take effect even if the name is taken.

- Use `rebuild` when you change the Compose file or any files used to build the images. The engine rebuilds images as `docker compose up --build` does and recreates only the containers affected by the changes. In the environment list, `configuration` identifies the file and `applied` shows when the engine last applied it.
- If the folder has neither a Compose file nor a `.cauldron` file, the operation reports that it found no services to run.

Use `POST environments/look` to inspect configuration without downloading, building or saving anything. For files the engine already has, send `{"name": "shop"}`. Otherwise send paths and text, using `null` when only the name matters, as in `{"files": {"compose.yaml": "services: …", "api/Dockerfile": null}}`. The response describes what the engine found.

| Field | Contents |
|---|---|
| `name` | Environment name from the configuration, or null. |
| `file` | First configuration file, for example `compose.yaml`. |
| `mistake`, `range` | Explain a configuration error and identify its location. When parsing fails, the remaining fields are empty. |
| `containers` | One entry per container with `name`, `image` or `build` folder, `starts` (`always`, `onDemand` or `byHand`), `waitsFor`, `volumes` and `ports`. Each port maps an `inside` number to an `outside` number. The container's own `outside` field lists paths it receives from Cauldron, such as `/var/run/docker.sock`. |
| `absent` | Missing inputs by `name` and `kind` (`folder`, `file`, `variables` for a variables file, or `variable`). Each entry identifies the affected `containers` and any available `example`. When `isRequired` is false, startup can proceed with an empty folder or variable. |
| `needs` | Variables and files requested in [`.cauldron`](cauldron-file.md#needs-for-variables-and-files). |
| `hasWork` | Whether `.cauldron` defines a development container. |

#### Retained environment volumes

Removing an environment's source files can leave its database intact. When you use `POST environments/rm` with `"files": true` and without `"volumes": true`, the engine records the source on the surviving volumes under `cauldron.left`.

A later Git import can reuse this data automatically. An automatic `create` under the same available name can reclaim the volumes without prompting when the repository address, branch and folder match. A different source gets the next free name. The engine reports the choice in a `message`.

Clients that ask the user first can call `POST environments/left` with the requested `name` and the same source in `from` as for `create`. The engine looks for unused Compose volumes with no current owner. It returns null if it finds none. Otherwise the response has these fields.

| Field | Contents |
|---|---|
| `project` | Original Compose project name, such as `shop`. Use this name to reclaim the data even if the new environment would otherwise be `shop-2`. |
| `volumes` | Each volume's stored `name` and its key in the Compose file (`volume`). |
| `from` | Source of the previous environment's files, or null when unknown. Volumes created by `docker compose` have no recorded source. |
| `isSame` | All retained volumes agree on the source and it matches the new one. Git sources must match in address (ignoring trailing slashes and a final `.git`), branch and folder. Sources without a Git address need the same explicitly supplied `mark`. |
| `free` | Available name for a new environment starting with empty volumes. |

- For a folder without a Git address, the client can supply a `mark` in `from`, such as a checksum of the contents. The engine compares the supplied marks. A matching folder name alone is insufficient.
- `open` with `take` transfers selected volumes. A volume that still belongs to an environment cannot be transferred. A Compose file that tries to use a protected volume without a transfer fails with `already in use by another environment`.
- `docker compose up` in the bundled terminal reuses volumes by Compose project name.

### Standalone containers

The editor uses these endpoints to run [standalone containers](using/containers.md) outside an environment. By default, wci denies requests from programs in an environment. **Everything in Cauldron** lifts this restriction.

| Request | Purpose |
|---|---|
| `GET look?image=nginx` | Inspect `name`, `config` (Docker `ContainerConfig` fields), `isHere` and `download` size in bytes. For an uncached image the engine requests metadata only, for the requested `platform`. A missing image returns 404 and an unreachable registry returns 503. |
| `GET runs` | Check pending `runs`, containers that exited with errors (`endings`), required variables (`asked`) and IDs marked for restart (`comingBack`). With `?stream=1`, receive the full state after each change. |
| `POST runs/start` | Send `{ name, settings, platform?, asks?, comesBack? }`. Use Docker's `POST /containers/create` body for `settings`. The request returns immediately while the engine pulls any missing image, creates the container and starts it. |
| `POST runs/answer` | Send `{ name, variables, container?, finishedAt?, madeUp? }` to supply missing variables. `madeUp` lists [generated passwords](#storage-usage) by variable name. |
| `POST runs/cancel` | Send `{ name }` to cancel a pending run or clear a failed one. Downloaded data stays available. |

**Retrying an exited container.** For `runs/answer`, copy the full `container` ID and exact UTC `finishedAt` string from `endings`. The engine checks the name, ID and exit before applying the variables and restarting that container. A later exit or manual stop invalidates the answer. A failed restart leaves the container, files and volumes intact.

**Following a new run.** Closing the view doesn't cancel a pending run. After startup, the entry leaves `runs` and the client can follow the container itself. If initial startup fails, the engine removes the container to release its name and keeps the `failed` entry.

**After an engine restart.** With `comesBack`, a container starts again unless you stopped it or its program exited. Closing or reloading the page doesn't count as a stop. Otherwise the container's restart policy applies. `runs/answer` keeps the original choice. See the [restart exception](#restarts-after-a-reload).
- Each run includes its `settings` and a `row` matching the `containers` shape of an [environment](#environments). Retries preserve `platform` and `comesBack` when present and use `row.lacks` for the remaining `asks`. When `asks` is set, the engine pulls the image and leaves the run in the `waiting` state until every variable listed in `lacks` is supplied.
- `endings` reports likely missing variables after a standalone container exits with an error. wci scans only the final lines of output from that run: `names` lists unset environment variables mentioned in those lines, and `lines` shows the context around the first one (or the final output lines from the first error when no variable names are found). Detection is text-based rather than image-specific, so it is heuristic and takes no action until the user responds.

### Builds

Whether you use `cauldron build`, `docker build` or `build:` in Compose, wci reads the Dockerfile and builds the image in Cauldron. Its builder follows BuildKit conventions for step order, image configuration, history, errors and warnings. It runs independently of BuildKit.

| Request | Purpose |
|---|---|
| `POST /build` | Upload the build context as an archive and get Docker's legacy build response. |
| `POST /cauldron/v1/build` | Build from a folder in a container or volume. The engine reads only the files the build uses. |
| `GET /cauldron/v1/artifact?name=NAME` | Fetch a registry artifact such as a dev container feature. Returns `{"digest": "sha256:…", "data": "…"}` with the first layer in Base64. |
| `POST /build/cancel?id=ID` | Cancel the build with the matching `buildid`. |
| `POST /build/prune` and `GET /system/df` | Prune the build cache or check its size. With `all`, pruning includes entries still used by images. Set `reserved-space` to retain the most recently used steps. |

Keep the client connected until the build ends. Disconnecting cancels the build, but completed steps stay in the cache.

For example, to build an image tagged `shop` from a folder in a container, send the following body to `POST /cauldron/v1/build`. The engine looks for `docker/Dockerfile` under `/work/shop` in container `3f1c9e`.

```json
{"context": {"container": "3f1c9e", "path": "/work/shop"}, "dockerfile": "docker/Dockerfile", "tags": ["shop"], "args": {"VERSION": "2"}}
```

The main context has a `container` or `volume` and a `path`. Additional named contexts in `contexts` can also supply an `image` or an `archive` (a Base64-encoded tar file, optionally compressed). Use `dockerfileInline` to send the Dockerfile text directly.

Other options correspond to `docker build` flags in camel case. They include `target`, `labels`, `platform`, `noCache`, `noCacheFilter`, `pull`, `secrets` (Base64 contents by ID), `extraHosts`, `network`, `shmSize` and `check`. Send registry credentials in `X-Registry-Config` as for [Compose projects](#compose-projects).

Read the response one JSON object per line. Progress uses the same lists as `docker buildx build --progress=rawjson`.

| Field | Contents |
|---|---|
| `vertexes` | Build steps. The first update names the step. Later updates report its start, completion or cache hit (`cached`). Use `first_line` and `last_line` to locate it in the Dockerfile. |
| `statuses` | Progress within a step, such as the layers of a base image. |
| `logs` | Command output in Base64. |
| `warnings` | Dockerfile warnings with the rule, relevant lines and a documentation link. |
| `image` | A successful build ends with the new image ID. |
| `error` | A failed build ends with the affected Dockerfile lines and, for a failed `RUN`, the exit code. |
| `checked` | A validation-only request (`check`) ends here. It fetches the base image configuration, caches it for ten minutes and skips downloading layers. If the registry is unavailable, validation omits warnings that need the configuration. |

- **The cache.** Cauldron reuses a build step's result when the previous state and the input files match. It compares file names, contents and permissions, ignoring timestamps. For `RUN`, Cauldron also checks the build arguments available to the command. Secret values don't affect the cache. The cache survives a browser restart and shares layers with stored images.
- **Platform selection.** If neither the Dockerfile nor the caller specifies a platform and the usual one is unavailable, wci picks another supported platform such as `linux/amd64`. The output image uses the selected platform. An explicit platform request fails if that platform is unavailable.
- Steps that do not need each other run at the same time, and stages that the result does not need do not run at all.
- `ADD https://…` follows the rules for containers: it does not reach the user's own network, and on a web page, only sites that allow it. If a server sends an ETag, the file is only downloaded again when that has changed.
- What wci does not have: contexts from addresses and Git, `ADD` from Git, `RUN --mount=type=ssh`, `RUN --security=insecure`, more than one platform in a build, and attestations. Each of them is an error that says so.
- Docker's own client normally builds with its plugin buildx, which needs BuildKit's protocol. With `DOCKER_BUILDKIT=0`, or without the plugin, it uses `POST /build`. To buildx, wci answers `POST /grpc` with an error that says so. Without that answer, buildx would download BuildKit and try to run it in a container.

### Logins

A program inside a container can request a login. A trusted client such as the editor displays the request and sends your answer. The engine remembers which environments can use each saved item. See [logins and secrets](logins.md) for what each type of approval grants.

Use `cauldron.connect({ canAnswer: true })` for a client that can show and answer prompts, change logins or grant access. VS Code extensions lack that permission and receive 403. `GET logins` omits stored secrets. Other responses can contain credentials, so keep them out of logs.

| Request | Purpose |
|---|---|
| `GET logins` | List items and their allowed environments, recent `refusals` (newest first) and `lock` state (`none`, `open`, `closed` or `lost`). With `stream=1`, receive the full list as a JSON line immediately and after each change. |
| `POST logins` | Add or replace a login matching `kind`, `site`, `repository` and `name`, for example `{"kind": "git", "site": "github.com", "name": "ada", "secret": "..."}`. For SSH, supply a private key as `secret` or let the engine generate one. The reply includes the public `key`. A duplicate SSH key name returns 409 to prevent loss of the old key. |
| `POST logins/variables` | Import variables in `.env` format, for example `{"text": "A=1\nB=2"}`. |
| `DELETE logins/ID` | Remove the item and revoke its grants in every environment. |
| `POST logins/ID/allow` | Grant access without a prompt, for example `{"project": ID, "at": "github.com/acme/shop", "mayWrite": true}`. With `gives`, programs in the environment can also receive the secret itself. |
| `POST logins/ID/forbid` | Revoke access with `{"project": ID}`. Include `at` to limit revocation to a specific destination. |
| `POST logins/unlock` | Supply a base64-encoded 32-byte key as `{"key": "..."}`. A wrong key returns 403. |
| `PUT logins/protection` | Change the key for logins, variables and personal files. For example, `{"protection": {"kind": "password", "salt": "...", "rounds": 2000000}, "key": "..."}`. Other methods are `passkey` with a `credential` or `browser`. Use `"protection": null` to remove the lock. |
| `DELETE logins/protection` | **Deletes saved logins, variables and personal files.** This resets storage after a lost key. |
| `GET logins/questions` | List pending prompts. With `stream=1`, receive the full array as one JSON line initially and after each change. |
| `POST logins/questions/ID/seen` | Send every ten seconds while showing a prompt. It expires after ten minutes on screen without an answer. |
| `POST logins/questions/ID` | Reply with `{"allow": "project"}` to grant access to the environment, or use `"once"` or `"no"`. Set `login` when several items match. |
| `POST logins/programs/ID` | Before launching `claude`, `codex` or `opencode`, send `{"container": "shop-dev"}`. The engine waits for any prompt and reports a [shared login](logins.md#agent-logins) (`{"login": "shared"}`) or a container-specific login (`own`). A program inside an environment can ask only for its own container. |
| `DELETE logins/refusals/ID` | Let the environment identified by `ID` ask again after three refusals. |

#### How a client handles a login request

Subscribe to the questions stream only while your client can display prompts. Programs receive an error immediately if there's no reader. For example, when `git push` requests write access to a repository, `asker` identifies the program, `wants` describes the operation and `logins` lists matching accounts.

```json
{
  "id": "5f0c...", "since": 1798089600000, "isRefused": false,
  "asker": {
    "project": { "id": "7f3a...", "name": "shop" }, "container": "shop-dev",
    "command": "git push", "startedBy": null, "agent": "Claude Code"
  },
  "wants": {
    "kind": "git", "site": "github.com", "repository": "acme/shop", "write": true, "gives": false,
    "address": "https://github.com/acme/shop.git", "account": null, "realm": "GitHub"
  },
  "logins": [{ "id": "a1b2...", "kind": "git", "site": "github.com", "name": "ada", "...": "..." }]
}
```

The field `wants.kind` tells the client what to show. The choices are `git`, `registry`, `ssh`, `variable`, `file`, `needs`, `act`, `access`, `project`, `unlock` and `text`. See [Access](#access) for `act`, `access` and `project`. For Git, tell the user when `gives` is true because the program will receive the token itself.

- **Locked credentials.** With [local protection](logins.md#local-credential-protection), `lock` starts as `closed` and the list appears empty. `protection` tells the page how to obtain the key. The first request starts one `unlock` prompt for all waiting programs. `POST logins/unlock` or an answer of `no` ends it. A `lost` state means the browser key is gone and the list starts over.
- **No matching account.** Include the sign-in with the answer, for example `{"allow": "project", "signIn": {"account": "ada", "secret": "..."}}`. The engine tries the server first. A `problem` of `refused` means the server rejected the credentials. `hidden` means the account can't access the repository. Both leave the prompt open. A null `problem` means the engine saved the login.
- **SSH.** The answer's `login` can select a key added while the prompt is open. Without a verified `serverKey`, the engine treats `project` as `once` because the destination of the signature is unknown.
- **Program-supplied text.** A program can supply any text, such as `Enter passphrase for key`. Quote it and show the requesting container. The program receives what the user types in `{"allow": "once", "text": "..."}`.

#### Requests from programs

Programs can ask through Docker's `/auth`, push and pull operations, through an SSH agent or through the following endpoints used by tools in `/opt/cauldron`.

| Request | Purpose |
|---|---|
| `POST logins/git` | `{"action": "get", "text": "protocol=https\nhost=git.acme.com\n"}`: what Git says to a [credential helper](https://git-scm.com/docs/gitcredentials). The answer is the text for Git |
| `POST logins/askpass` | Pass a prompt such as `{"text": "Enter passphrase for key '/root/.ssh/id_ed25519': "}` from `GIT_ASKPASS` or `SSH_ASKPASS` and receive the typed answer. |

Only the runtime's Git gateway can use `POST logins/sign-in`. Its response contains the credential, so the page, extensions and programs receive 403. For example, the gateway can send `{"address": "https://github.com/acme/shop.git", "write": true, "realm": "GitHub", "refused": null, "isSilent": false}`. After a rejection, `refused` identifies the login the server declined.

With `"isSilent": true` the engine uses existing grants without prompting. A refusal returns 403 and an unavailable prompt returns 503. Display `message` to the user.

### Access

The editor uses these requests to review and change [environment permissions](using/settings.md#checking-environment-access). Programs in containers receive 403 even if the environment has broad permissions.

For example, `GET access/shop` lists the permissions for `shop`. You can use the environment ID in place of its name. The API calls this identity `project`.

```json
{
  "project": { "id": "4c0e…", "name": "shop" },
  "lines": [
    { "id": "agents/change", "section": "agents", "what": "Change containers",
      "covers": "Start, stop, create and remove containers of shop, run commands in them",
      "state": "asks", "states": ["never", "asks", "always"] },
    { "id": "containers/docker", "section": "programs", "what": "Use Docker", "covers": "…",
      "state": "always", "states": ["never", "asks", "always"] },
    { "id": "projects/91ab…", "section": "projects", "what": "blog",
      "covers": "All of it: files, secrets, logins, containers and their ports",
      "state": "always", "states": ["never", "always"],
      "used": { "time": 1766530000000, "by": { "container": "shop-dev", "command": "" } } }
  ],
  "leftovers": [
    { "container": "shop-worker", "kind": "volume", "what": "old_data",
      "project": { "id": "0b7d…", "name": "old" } }
  ],
  "running": ["shop-db", "shop-web"],
  "refused": [
    { "request": "docker inspect blog-db", "count": 2, "time": 1766530000000,
      "reason": "there is a container blog-db, but it does not belong to shop",
      "by": { "container": "shop-dev", "command": "" } }
  ]
}
```

- **Displaying permissions.** The engine supplies rows in display order. `states` lists the choices available for each row.
- **Changing a permission.** Send `POST access/shop` with `{"id": "agents/change", "state": "always"}` to change a row and get the updated list. For another environment, use its name or ID as in `{"id": "projects/blog", "state": "always"}`. Use `never` to revoke access or `asks` to prompt when a program requests a resource.
- **Who can grant access.** Page clients can revoke access. Only a connection with `canAnswer` can grant access directly. For others the editor prompts the user (kind `access`) so an extension can't raise its own permissions. A refusal returns 403, an unavailable prompt returns 503 and a renamed or removed environment returns 409.
- **Repeated refusals.** After three refusals, `programs/questions` becomes `never`. Set it to `asks` to allow prompts again.
- **Running containers.** `running` lists containers other than the development container that can continue running after revocation. `leftovers` lists revoked volumes and networks they still use until they stop.
- **Refused requests.** `refused` keeps up to 200 entries, newest first, until the environment is removed. Repeated attempts increment `count`.

**Agent requests.** Before changing a container, an agent tool in the editor asks for permission with `POST access/ask` and `X-Cauldron-As`. For example, this request asks to run `psql -l` in `shop-db`.

```json
{ "agent": "Claude Code", "act": "run", "what": "shop-db", "command": "psql -l", "session": "a81f…" }
```

The request waits for approval and returns 204, 403 with an explanation or 503 if the editor can't ask. Approval alone performs no action. Programs inside containers use the `containers/docker` permission on the Docker socket and can't issue this request.

- `wants` includes `act`, `what` and `command`. For `create`, `what` names an image. For `start`, `stop`, `restart`, `remove` or `run`, it names a container in the environment. A missing container or the development container gives an error before the prompt.
- `once` approves one request. `project` sets `agents/change` to `always` for the environment. A refusal blocks the same request for ten minutes, including through the socket.
- `session` comes back as `asker.session` so the editor can identify the waiting agent session.

**Requests between environments.** For kind `project`, the field `project` identifies the other environment. The field `thing` names the requested resource, for example `{"kind": "volume", "name": "blog-data"}`. Other kinds are `container`, `network` and `port`. Answering `project` grants access to the whole other environment. Answering `no` keeps the resource hidden. `once` is invalid.

Pending requests between the same two environments share the answer. Renaming or removing either environment, or changing the permission directly, cancels the prompt.

**Docker socket requests.** These include `"isSocket": true` and a Docker command in `command`. The action can also be `other`. Answering `project` changes `containers/docker`.

## Client connections

- **Editor and side panel.** Both send [messages](#messages) to wci with the same methods, paths and bodies as Docker requests.
- **Inside a container.** Use HTTP over `/var/run/docker.sock`. Every user of the bundled terminal or development container can use its built-in socket. In another container, request the mount `/var/run/docker.sock:/var/run/docker.sock`. There, only root and its group can use it. Check [environment access limits](#environment-access-limits) before sharing a socket.
- **On a development computer.** `node core/web/daemon.ts --socket PATH` serves the engine to Docker clients outside the browser. See the [engine setup instructions](../core/README.md#run-the-engine).
- **Testing against Docker Engine.** Use the [development proxy](#development-proxy).

The engine handles HTTP/1.1, including chunked bodies, multiple requests per connection and two-way streams. An adapter can carry a complete HTTP connection over the message channel by sending `POST /cauldron/v1/http` with `upgrade` and forwarding the bytes.

For a TCP listener, use `?hosts=a,b` to restrict the `Host` header to the listed names. This prevents other sites from reaching the engine with a hostname that resolves to `127.0.0.1`.

**Streaming output.** The `attach`, `logs`, `exec` and `pull` operations can run for a long time. Clients need to keep reading and handle two-way traffic.

- With `attach` or `exec`, every attached client receives all program output. A slow reader can block the program until the client reads again, disconnects or the program terminates.
- With `logs`, a slow reader can miss the oldest output. The program continues. Both kinds of reader can finish reading buffered output after the container is removed.

### Messages

An editor can have several terminals open, each sending input and receiving output at the same time. The editor and side panel use a browser message channel so these streams can share a connection with ordinary requests. This avoids the browser's per-address HTTP connection limit.

Every message has a `type` and the `id` of its request. The client chooses the `id`.

| Type | From | Other fields | Meaning |
|---|---|---|---|
| `request` | Client | `method`, `path`, `headers`, `body`, `upgrade`, `upload` | As in Docker's API. `upgrade` asks for a connection that goes both ways. With `upload`, the body follows as `data` and `end` |
| `response` | Server | `status`, `headers`, `input` | `input` is true if the connection goes both ways |
| `data` | Both | `data` | A piece of the response or of the input, at most 64 KB |
| `end` | Both | | This side has finished sending `data`. The peer may continue. After the server ends its stream, the client may send only if the response type is `application/vnd.cauldron.socket`, as for `connect`. Other programs stop reading input when their output ends. |
| `more` | Both | `bytes` | The receiver has read this much, so the sender can send this much more |
| `cancel` | Client | | Stop this request |
| `error` | Server | `message` | The request failed or the response stream ended unexpectedly |

Each side can send 256 KB before it has to wait for `more`. Without that limit, a container that prints faster than the panel can draw would fill the memory.

The messages travel over a `MessagePort` to wci. During development they travel over a WebSocket to the proxy, at `/cauldron/v1/channel`. There, `data` is a binary message that starts with the `id` in 4 bytes, and all other messages are JSON.

## Development proxy

To compare a Cauldron client with Docker Engine, connect through the development proxy. Docker's API grants extensive control over your computer. Use only the [endpoints](#endpoints) and [container options](#creating-a-container) that wci supports. The proxy applies the following limits.

- listens on 127.0.0.1 only
- creates a new access token each time it starts, and refuses requests without it
- offers only the endpoints for the first version
- adds the label `cauldron.dev=true` to everything it creates
- only shows and changes containers, volumes and networks with that label
- refuses every option that is not in the "Supported" column
- only removes images that it pulled itself since it started

The proxy is a development tool. It is not part of the product.

## Events

wci sends an event only after the change is visible in lists and details. Docker can send `start` up to 100 ms before the published ports appear.

## Published ports

[cauldron-bridge](installation/bridge.md) accepts only local clients on published ports, regardless of the address in the request. See the [macOS binding rules for low ports](../bridge/README.md#connection-and-destination-rules). Docker's own default exposes ports on all interfaces. If a requested host port is already in use by another program on the computer, wci can still start the container. Check `ports` and `refused` in [`GET network`](#bridge-status-and-port-forwarding). A full local build can still open [Preview](using/networking.md#open-preview) through its server. A static site or browser extension requires the bridge to bind the port.

Cauldron adds `"OpenPorts": true` to `HostConfig` for development containers. As programs start and stop listening, the runtime manages [automatic TCP forwards](networking.md#ports) for them.

## Errors

Errors use Docker's format: an HTTP status and a JSON body such as `{"message": "No such container: web"}`.

---

[Technical reference](reference/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
