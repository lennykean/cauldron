# Docker API

[Documentation](README.md) / [Technical reference](reference/README.md)

[wci](how-it-works/engine.md), Cauldron's container engine, implements a subset of [Docker's Engine API](https://docs.docker.com/reference/api/engine/). The editor, Chrome extension panel and bundled `cauldron` and `docker` commands query the same engine. For example, `GET /containers/json` lists running containers visible to the caller. Add `?all=1` to include stopped containers.

- [Docker endpoints](#endpoints), [container options](#creating-a-container), [exec](#running-a-command-in-a-container) and [published ports](#published-ports)
- [Host files](#host-files), [project identity](#project-identity), [access limits](#project-access-limits) and [cleanup rules](#project-cleanup-rules)
- [Cauldron extensions](#cauldron-api-extensions), [Compose](#compose-projects), [environments](#environments) and [builds](#builds)
- [Runtime statistics](#runtime-statistics), [storage](#storage-usage), [terminals](#terminals), [restarts](#restarts-after-a-reload) and [recovery](#saved-states-and-recovery)
- [Client connections](#client-connections), [messages](#messages), [events](#events) and [errors](#errors)

## API versions

Docker requests accept prefixes from `/v1.44` through `/v1.53`. Omitting the prefix selects the newest supported version. The [TypeScript client](../extension/api-client/src/client.ts) uses 1.45, which supports mounting a subdirectory of a volume. The [command-line client](../cli/src/engine.rs) negotiates a version with the engine unless `DOCKER_API_VERSION` is set. Cauldron-specific routes use `/cauldron/v1/` on their own.

To test with Docker's official client, [run the engine in Node](../core/README.md#run-the-engine). [`daemon.ts`](../core/web/daemon.ts) forwards requests to wci. The [development proxy](#development-proxy) tests the opposite direction, connecting Cauldron clients to Docker Engine.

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

- **`localhost:5000/app` is in the registry of the container that publishes port 5000,** as with Docker, for pulls, pushes, builds and logins. The page never looks for it on the PC: another program there can have the same port. If no container publishes it, the answer is Docker's "connection refused". The engine for Node, which is on the PC itself, asks the PC then.
- `distribution` answers with status 501 and says why.
- `images/search` asks Docker Hub, or another registry if the term begins with its host, such as `quay.io/redis`. Few of them have a search. Nobody's login goes along.
- The first message about a layer of a pull has the size of its download in `progressDetail.size`. Docker does not say that.
- wci runs on one machine. It rejects Swarm initialization and joins. Requests for services, nodes, tasks, secrets and configs report that the node is not a swarm manager. Docker plugins are unsupported.
- Without `all`, pruning volumes only removes anonymous ones, as in Docker.
- [Project cleanup rules](#project-cleanup-rules) protect project files during pruning.

### Project cleanup rules

A volume with no container attached can hold the only copy of a project's files. wci protects those files even when Docker would consider the volume unused. For other project resources, pruning depends on [which project made the request](#project-identity).

| Project resource | `prune` with any flags or filters | Explicit `rm`, including `-f` |
|---|---|---|
| Volume holding the project files | Always kept | Status 409 with `volume is in use` and instructions for removing the project |
| Development container | Always kept | Docker rules apply. Project files remain. |
| Stopped services from the project's Compose file | Kept unless the owning project requests the prune | Docker rules apply |
| Networks needed by a protected container | Kept while the container is protected | Docker rules apply |
| Other named volumes | Kept unless the owning project requests the prune | Docker rules apply |
| Named images that neither a pull nor a build can recover | Kept unless the owning project requests the prune | Docker rules apply |
| Other resources, including containers started manually in the terminal, anonymous volumes, other images and build steps | Docker rules apply | Docker rules apply |

- **Project removal.** `cauldron project-rm NAME` keeps the project files. Removing the project **with its volumes** from the project page or with `cauldron project-rm --volumes NAME` deletes those files, including unpushed changes, and the containers' data. Both ask for confirmation by default. `compose down -v` removes only volumes created by Compose.
- **Home and settings.** The home folder, logins and settings are outside the volumes exposed by these requests.
- **Prune response.** Successful requests return status 200. When wci keeps resources, the response can include `"Spared": [{"Kind": "files", "Name": "blog", "Project": "blog"}]`. Possible kinds are `files`, `data`, `container` and `image`. The bundled command summarizes them on standard error.
- **Volume listing.** The `dangling=true` filter excludes the project files volume so cleanup scripts skip it.
- **Missing files.** If an older version removed that volume, the environment reports `"filesGone": true`. Existing containers can still start. Operations that would recreate them fail.

## Creating a container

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

With `shop-dev` running and the [example script](using/editor.md#running-a-file) saved, `docker exec shop-dev node sum.js` starts another process in that container. The table shows the three exec requests, omitting the Docker version prefix. Use the command ID returned by the create request in the next two paths.

| Request | Result |
|---|---|
| `POST /containers/shop-dev/exec` with `{"Cmd":["node","sum.js"],"AttachStdout":true,"AttachStderr":true}` | Status 201 and an `Id` for the command. The program has yet to start. |
| `POST /exec/{id}/start` with `{"Detach":false,"Tty":false}` | The connection streams standard output and error. In this example standard output contains `The sum is 6`. |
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
| `/var/run/docker.sock` | wci's own socket. The socket grants control of containers subject to [project access limits](#project-access-limits). Programs inside the container cannot remove or replace the file |
| `/etc/localtime`, `/etc/timezone` | Nothing, and a warning. The container keeps the time zone of its image. If somebody has created the file on the host, it is mounted like all others |
| `/dev`, `/proc`, `/sys`, and what is in them | An error, because the host has no such files |

- **If nothing is there,** `-v` creates a folder and `--mount` fails. wci looks again at each start. All of this is as in Docker.
- For a **missing file**, use `:file`, as in `-v /root/.npmrc:/root/.npmrc:file`. wci creates an empty file that the program can populate on first login.
- `docker inspect` shows these mounts with the type `bind`, also those that a project was given while its container runs. The files are in no list of volumes, and pruning does not remove them.

## Project identity

A project consists of a development environment and the resources created from its files or through the Docker socket in its containers. The engine sets the `cauldron.project` label on containers, networks and volumes to the project name. Only the engine can set that label. Other labels can come from an image.

wci tracks ownership by a random project ID. Reusing the name `shop` alone does not transfer its [retained volumes](#retained-project-volumes) to a new development environment. **An automatic Git import can reclaim them** under the same name when the repository address, branch and folder match. A direct `docker compose up` in the bundled terminal also reuses volumes by Compose project name.

### Project access limits

Every dev environment is such a project, with the same name. One that was made before there were projects becomes one when somebody opens it, with its containers, volumes and networks. An environment that somebody describes with Compose labels of their own stays without limits.

By default, the Docker socket in a project's containers gives programs access to that project's resources. The following rules also apply to agents running there.

- **What belongs to others does not exist.** It is not in lists, events and sizes, and its names and IDs lead to Docker's answer for something that is not there: 404, `No such container: blog-db`. Networks that every engine has are for everybody, but only show the project's own containers.
- **A name that somebody else has is taken,** because names are for all of Cauldron. The error says `already in use by another project`. This is all that a project learns about others.
- **Of the requests below `/cauldron/v1/`, only some are open:** `projects`, `build`, `artifact`, `files`, `connect`, `listen`, `exec` and `logins`. A new one is refused until somebody has thought about it. The answer has the status 403 and says where a person can allow more. `POST access/ask` is open too, but only for the page, see [Access](#access).
- **Everything that comes from its files has the same limits,** whoever presses the button: a Compose file or a Dockerfile that somebody starts from the page, and the containers that come out of it.
- **[Host files](#host-files).** By default, a project can read only the host files Cauldron supplies to its environment as read-only mounts. You can [authorize a bind mount](using/settings.md#checking-project-access) with **Read** or **Read and write** access. A writable mount lets programs change the original file or folder in Cauldron Home.
- **The name of an image belongs to whoever has given it.** After `docker tag mine node:24`, or a build, a commit or a load, only this project has that name, and it comes before the one that everybody has. For people and all other projects, `node:24` is what the registry says. A person can use an image of a project by its ID.
- **For everybody are only images from public registries,** such as Docker Hub and `ghcr.io`, pulled without a login and for the usual platform. All others are only there for the project that has pulled them. A project lists what it has pulled, made or used, and `docker rmi` takes nothing away from others. If a registry wants a login and the client has sent none, the engine uses the person's [registry login](logins.md#registries).
- **Names that begin with `cauldron/`** are for the images that come with Cauldron. Nobody can give them.
- **Each project has its own cache for builds,** also for `RUN --mount=type=cache`. So the first build of the same Dockerfile in another project does everything again.
- **The network `bridge` and published ports** look as in Docker, but no container of another project is there. [Between projects](networking.md#network-isolation-between-projects) has the rules. Two projects still cannot publish the same port.
- **A dev environment does not end itself.** Programs in a project cannot stop, restart, pause, rename or remove the container in which people work. The error leads to the page of the project.
- **Labels that start with `cauldron.` only come from Cauldron.** Programs, files and images cannot set them, and get a warning.

The editor and bundled terminal can manage containers across projects. Some requests, including [machine-wide CPU and memory limits](#cpu-and-memory-limits), require a client outside all containers. This excludes the bundled terminal.

Under [Access](#access), you can grant access to a specific project. **Everything in Cauldron** (`projects/everything`) covers all containers, volumes and files, including resources outside any project. It also permits writable mounts of files and folders in Cauldron Home without separate approval for each path. This grant leaves the restriction on machine-wide CPU and memory limits in place.

Revoking access applies to new requests immediately. A running container keeps an attached volume or network from the other project until it stops. It cannot restart with that resource while access is revoked.

Inside of a project, all programs have the same rights, and so have an agent and the terminal of the person: the engine cannot tell them apart in a way that nobody can fake. But a person can say for the whole project what its programs may do with the socket, with the line `containers/docker` of [Access](#access):

- **`always`:** everything above. This is how a project begins.
- **`asks`:** whatever changes something waits until a person has allowed it, as for a login. Free are `GET` and `HEAD`, `auth`, `wait`, `resize`, `images/create`, `networks/create`, `volumes/create`, the start of an `exec` that was allowed, and those requests of `projects` that only read. A yes is for one request. The program that has sent it can go on with the container that it has made, and nobody else can. A new request asks, until somebody has put it on the list in `socket.rs`.
- **`never`:** 403 for everything except `_ping`, `version` and `logins`.

It counts for each request, also on a connection that is open already. What runs does not stop: an `exec`, or a container. Requests of the page have no such limit, and neither have those with `X-Cauldron-As`.

A volume with the label `cauldron.shared` that belongs to no project can be mounted by all of them, but only to read. The tools in `/opt/cauldron` are in such a volume.

With the header `X-Cauldron-As: CONTAINER`, a request has the limits of a program in this container. The page sends it for the tools of agents, because these run in the page. Programs in containers cannot use it.

## Project files

Many Compose files mount a folder from the PC, for example `./src:/app`. There is no PC folder in the browser. The files of a project are in a volume, and `./src:/app` mounts the folder `src` from inside that volume.

A request says where the project is in one of two ways:

- **In a container:** `cauldron compose` in the terminal sends the ID of the terminal's container and its working directory. Every path then means what it means in the terminal, and wci looks up which volume is mounted there.
- **In a volume:** this works without any container. Absolute paths start at the root of the volume.

Both are the same project. Its containers remember the files by the path where Docker keeps the contents of volumes, for example `/var/lib/docker/volumes/shop/_data/compose.yaml`. If a project is in the root folder of a volume, its name is the name of the volume, unless the files or the request give it another one.

| Path in a Compose file | What happens |
|---|---|
| `./src`, `../other`, `~/data`, `/work/src` | wci mounts the file or folder from the volume where this path leads. Like Docker, it creates a folder that does not exist |
| `/var/run/docker.sock` | The container gets wci's own socket, with the [limits](#project-access-limits) of the project |
| `/etc/localtime`, `/etc/timezone`, read-only | Not mounted, with a warning. The container keeps the time zone of its image |
| Any other path that does not lead into a volume, such as `/proc`, `../other` above the root of the volume, or a folder that belongs to the terminal's image | An error with the file, the line and the path |

wci reads everything else from the same place: `env_file`, `configs` and `secrets`, the context of a `build`, and the folders of `develop.watch`. `watch` looks for changes every half second, or less often if the project is so large that looking takes longer than 50 ms.

## Cauldron API extensions

Cauldron endpoints start with `/cauldron/v1/` and omit the Docker API version prefix.

| Endpoint | Purpose |
|---|---|
| `machine` | What runs right now: processes, connections and events. See [Runtime statistics](#runtime-statistics) |
| `terminals` | Programs whose terminals stay when nobody looks at them. See [Terminals](#terminals) |
| `files` | Read, write and list files in volumes and containers, and those of the host. See [Files](#files) |
| `volumes` | `DELETE /cauldron/v1/volumes/NAME?ifEmpty=1` removes a volume only if it is unused and empty, answering 409 if there is a file or somebody is writing |
| `connect` | A connection with a program in a container. See [Programs in containers](#programs-in-containers) |
| `listen` | A socket in a container where programs connect to the client. See [Programs in containers](#programs-in-containers) |
| `exec` | A signal for a program from Docker's `exec`. See [Programs in containers](#programs-in-containers) |
| `projects` | Check, start, stop and list Compose projects. See [Compose projects](#compose-projects) |
| `environments` | Make dev environments, and open, stop and list them. See [Environments](#environments) |
| `look` | What an image needs, also before it is pulled. See [Standalone containers](#standalone-containers) |
| `runs` | Run a container without a project. See [Standalone containers](#standalone-containers) |
| `build` | Build an image from files in a container or a volume. See [Builds](#builds) |
| `logins` | Logins, keys, variables and files that belong to the person, and which project may use them. See [Logins](#logins) |
| `access` | What a project may use besides what belongs to it, and what was refused. See [Access](#access) |
| `network` | Whether cauldron-bridge is connected, and what containers could not reach. See [Bridge status and port forwarding](#bridge-status-and-port-forwarding) |
| `http` | A whole HTTP connection over the message channel. See [Client connections](#client-connections) |

The [router](../core/crates/wci-core/src/router.rs) handles built-in routes such as `files` and `terminals`. The [web engine](../core/crates/web/src/lib.rs) registers `projects`, `environments`, `runs` and `network` with `Engine::extend(name, part)`. Each registered part implements `Extension`. It can call Docker's API through `Engine::call` without HTTP.

Clients that also support Docker Engine must handle missing Cauldron routes. An absent endpoint returns 404. A request that requires an unsupported runtime operation returns 501 and names the missing operation.

The TypeScript client [`CauldronClient`](../extension/api-client/src/cauldron.ts) uses the types in [`cauldron-types.ts`](../extension/api-client/src/cauldron-types.ts), [`project-types.ts`](../extension/api-client/src/project-types.ts) and adjacent files. The [Rust types](../core/crates/api/src/lib.rs) live in `core/crates/api/src`. Names are in camel case, times are milliseconds since 1970, and sizes are bytes. Errors have Docker's format.

Two fields are new in answers of Docker's. One is `State.EndedBy` in the details of a container that does not run, and `EndedBy` in the list. It is `user` if somebody has stopped it, and `engine` if it ended together with wci, for example because the page was closed. If its program has ended by itself, the field is not there. Without it, an exit code of 137 does not say whether something is wrong.

Another one is `State.Doing` in the details and `Doing` in the list, only as long as it goes on: `starting`, `stopping` or `restarting`. For Docker, a container is `running` until its program has ended, and that can take ten seconds. An event of the type `cauldron` with the action `doing` says that it has begun, or that it is over, also if a start has failed. It only goes to clients that ask for this type in their filters, so `docker events` does not show it. Docker's own events come as always.

### Container updates and repairs

`POST containers/NAME/change` gives a container other variables and ports, which Docker cannot do. The body is `{"Env": [...], "PortBindings": {...}}`, as in Docker's request that creates one, and has everything that it gets. Those of its image are not among them, and stay. A container that runs restarts, and one that is off stays off. It keeps its ID, its files, its volumes without a name, its networks and its labels. A port that another container has is refused before anything stops. The old values stay in the same record until it has run for ten seconds with the new ones, or has ended with 0. Until then, `Changed` in the list has the names of the variables and ports, without their values, and `POST containers/NAME/change/back` brings them back. If the engine ends in the middle, there is one container with the new values, and it comes back like everything that ran. The same is true for every restart. The engine refuses containers of a Compose project and dev environments, because their files say what they get, and those with `--rm`. Programs in projects cannot send either request.

`POST containers/NAME/repair` repairs the damaged files of a container that does not run, with what can still be read. The answer is `{"found": TEXT}`. The label `cauldron.rescued` of the container has the same text, and `cauldron.rescued.names` has a line for each thing that is not as it was: `incomplete PATH`, `missing PATH` or `uncertain PATH` for files that have lost something, and `changes FROM TO FILES` for a time in which something is missing, with the number of new files that it can be at most. `FROM` is `0001-01-01T00:00:00Z` if nobody knows it. For a volume, `docker volume create --opt rescue=NAME NAME` repairs the volume in place. Both operations leave the container stopped. Start it separately after a successful repair. See [Damaged files](machine.md#file-damage-and-recovery).

### Runtime statistics

`GET machine` returns a snapshot of the running system. The live network view, statistics and process lists use this snapshot.

| Parameter | Meaning |
|---|---|
| `stream=1` | One JSON line now, and another one after each interval |
| `interval` | In milliseconds, from 50 to 10000. 250 without it |

Every line is complete, so a client can start with any of them. It has these fields:

| Field | Contents |
|---|---|
| `time`, `cpus`, `memory` | When this was true, how many CPUs programs can use, and how much memory is `used` of the `total` |
| `space` | The engine returns `null` before the first disk measurement, then a [disk usage object](#disk-capacity-and-limits) with sizes in bytes and a `place` field. |
| `programs` | How many are `running`, where each container counts like one more, and the `most` that a browser has room for. With `isLost`, the browser gives this tab nothing more although there should be room, and nothing new can start until somebody opens Cauldron in another tab. `reserved` is how large the memories of all programs are together, used or not: that is what the browser counts. If it has a limit for that (Chromium on Linux has one, macOS has none), `limit` is the most that `reserved` may become. Not there without a limit for programs |
| `refusals` | Who got no memory because there was no room, the oldest first: the `container`, the time `at`, and `what` it was. `start` means that the container has not begun to run because of it. A `program` got Linux's error for it (`ENOMEM`) and can go on: `pid` and `program` say which one, and `asked` how much it wanted in bytes. For a new process, that is its parent, without `asked`. An entry goes when its container starts again. Not there without any |
| `pulls` | The downloads of images that go on, the oldest first: `image`, `done` and `total` in bytes without the layers that are here already, and `by`, the ID of the container with the program that wants it. That is null for people and for the page. Not there without any |
| `containers` | ID, CPU time and memory of each container that runs: the numbers of `docker stats`. `reserved` is its part of `programs.reserved` |
| `processes` | Container, `pid` and `parent` as the container sees them, name, command, user, state, threads, start time, ports that it listens on, memory, and `cpu`: the CPU time since its start in milliseconds |
| `connections` | TCP, UDP and Unix sockets that have two ends. See below |
| `events` | `fork`, `exec` and `exit` of processes since the line before. The first line has none |
| `missed` | How many events and ended connections are not in this line although they are new. Usually 0 |

- **Everything that counts up is a total.** The client calculates speeds from two lines. A line that is lost then does no harm.
- **Nothing is missed.** A process that started and ended between two lines is in `events`. A connection that opened and closed between two lines is in the next one, with `closed` set, and gone from the one after that. One line has at most the latest 1,000 of each, and `missed` counts the rest.
- **The processes and the events fit together.** Both are from the moment `time`: every process that is new in this line has its `fork` there, with the same time as its `started`, and every process that has ended since the line before has its `exit` there.
- **A connection** has a `client` that opened it and a `server`. An end outside of all containers has `container: null`, and the name that the container looked up. A connection through a published port has the port on the PC in `published`, also if it comes from a preview. If there was no connection, `error` says why, for example `ECONNREFUSED`.
- **`through`** says what carries a connection to the outside, or from there: `scry` for web requests from the browser, and `cauldron-bridge` for connections of the PC, also those to published ports. It is null for all others: those between containers, those from previews, and those that the machine did not let out.
- **UDP has no connections.** Two ports that send packets to each other count as one, from the first packet until 30 seconds after the last one. Name lookups are among them, with a server outside at 127.0.0.11. Pings are not.
- **`sent` and `received`** are the bytes from the client to the server and back. `sentAt` and `receivedAt` say when each direction last carried something. With these times, the live view can show a request on its way through several containers in the right order, although all of it happened within one interval.

### CPU and memory limits

All three methods on `/cauldron/v1/machine/limits` require a client acting outside any container or project, such as [Cauldron Settings](using/settings.md#limiting-resources). Requests from a container, including the bundled terminal, return 403 even for `GET`.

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
| `onDisk` | How long the files are that the browser has for this, with places for new files. So it can be more than `used`, and it is what the PC sees |
| `most` | The largest size that makes sense now: what is used, and what the browser would still take. It is not exact, and null if nobody knows. A larger size is accepted, but `free` then says less |
| `raisedFrom` | Legacy default for older engines that raised the initial size. Null in host-managed and explicit modes |
| `isDiskFull` | The disk of the PC has refused something, and is still full |
| `deletion` | Null, or the browser has deleted everything while the page is open. `at` is when that was noticed. `saved` is null as long as what containers have open can only be read, and `fsync` fails. After that, it has the names of what is saved again: `volume-NAME` and `container-ID` |
| `isKept` | Whether the browser has promised to keep everything |
| `place` | Every measured `space` object includes `place`. Its value is `disk`, `memory` in a private window, or `unsure` when the storage checks disagree. |

For compatibility with older responses, the [TypeScript client](../extension/api-client/src/cauldron-types.ts) also accepts a missing `space` or `place` field.

### Storage usage

`GET kept` lists storage usage for the page, including Cauldron data that `docker system df` omits. Projects cannot issue this request.

| Field of a thing | Contents |
|---|---|
| `kind`, `id`, `names`, `project` | `container`, `image`, `volume` or `build`, and what is there once: `home` (Cauldron's own files), `moments`, `programs` (translated for this browser), `engine` (its list and logs) and `other`, which nobody can name |
| `size` | Bytes on the disk, without the layers. Null if the machine cannot tell |
| `layers` | The digests of its layers. The field `layers` of the answer has the size of each one, once |
| `neededBy`, `isBusy` | The containers that need it, also those that do not run, and whether something uses it now |
| `lastUsed` | Null if nobody has noted it. Images and volumes count as used when a container with them starts or ends, and images also when they are pulled or built, or a build begins with them |
| `lastUser` | The container that has used an image or a volume last, with its `image` and `project`, as they were called then. It is also there when the container is gone. Null if nobody has noted it |
| `returns` | How it comes back: `pull`, `build`, `byItself`, or `never`, also if nobody knows better |
| `isCache` | Only there for the `~/.cache` of a project. `neededBy` does not protect it: whoever wants the room deletes the files in it, also while the container runs |
| `isOurs` | It belongs to Cauldron itself |

`DELETE kept/programs` deletes the translated programs. Those that run go on, and the next ones need a while longer again.

- **What removing something gives back** is its `size`, and the layers that nothing else has. `freedWithout` in the client adds this up.
- **`pull`** means that the image has a digest from a registry that is not on this PC. The registry can still have lost it, or want a login.
- **`used` is what everything needs,** as in `space` of `GET machine`, and all sizes are counted in the same way. It was measured at the same moment as they were, and the number in `GET machine` is up to 10 seconds old, so do not compare that one with them.
- **`total` is how long all files are,** as `onDisk` in `space`, from the same moment. It is more than the sum: the machine keeps a [reserve](machine.md#disk-usage-and-limits) for a full disk, and files have places that are free.
- **To free room, remove things by their names.** A prune would also take what has come since somebody looked at the list.

`GET kept/passwords` has the passwords that Cauldron has made up for the data in volumes: `{"shop_data": {"DB_PASSWORD": "amber-kelp-otter-5842"}}`. A project cannot ask for it. A database keeps its first password, so whoever uses the data again needs that one. A project that gets its earlier data and has no value for such a variable finds the password in its `.env`, and a message names the variable. If somebody has to bring that file, it is still asked for first. Only a volume without a file gets a password: one with older data has another, which Cauldron does not know.

- **It belongs to the data.** It stays when the container or the project goes, gets a new name with the volume, and is gone when the volume is. The first one counts, whatever somebody says later.
- **Only what nobody has chosen is in it.** For a project, `environments/open` has these in `madeUp`, and every new volume of the project gets them. For a container, the label `cauldron.made-up` has the names of the variables, between commas, and the engine takes the values from its variables. `runs/answer` writes this label.
- **It is in no label and in no event.** Whoever can ask for it can read the data as well. What people have typed themselves is in [Logins and Secrets](logins.md), or nowhere.

### Terminals

With Docker's `exec`, a program belongs to one connection, and whoever comes later sees nothing of it. A terminal from here stays when its client leaves. Any number of clients can attach to it, now and later, also from other tabs, and each one gets the screen as it is.

| Request | Purpose |
|---|---|
| `POST terminals` | `{"container": "shop-dev", "exec": {...}, "labels": {"name": "Shell"}}` prepares a program. `exec` has the options of Docker's `exec`. `labels` are for the clients, and have at most 16 KB. `history` is how much is kept of the lines that have left the screen, in bytes: 1 MB without it, and at most 4 MB. Returns `Id` |
| `POST terminals/{id}/attach?h=24&w=80` | A connection that goes both ways, with status 101. The first client starts the program. The size is optional, and becomes the size of the terminal |
| `GET terminals` | All of them, the oldest first. With `stream=1`, JSON lines: the complete list now, and again after each change, at most four times a second |
| `POST terminals/{id}` | `{"labels": {"name": "Tests", "color": null}}` changes labels. `null` removes one |
| `DELETE terminals/{id}` | Closes it. The program gets SIGHUP, and SIGKILL after five seconds. The answer comes when it has ended |

- **The ID is one of Docker's**, so `exec/{id}/resize` and `exec/{id}/json` work for it as well.
- **First comes a picture:** text and control sequences that make an empty terminal of the same size look like the one that is there, with the lines that have left the screen, colors, cursor, title and everything that the program has switched on. After that comes what the program writes. The picture asks nothing and rings no bell.
- **Questions of programs,** such as where the cursor is, get one answer. It comes from the client whose person has typed last. If nobody is attached, the engine answers.
- **A slow client:** if it has not read 256 KB, the program waits for it for up to a second. Then the client gets a new picture instead of what it has missed.
- **When the program has ended,** the connection ends, and the terminal stays in the list for five minutes with its `exitCode` and its last screen. If it does not start, `attach` fails with the reason.
- **`status`** is what programs say about their work with the [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status), OSC 7501. Coding agents do: `state` is `idle`, `working`, `blocked`, `done` or `error`, and `kind` says what a blocked one waits for: `permission`, `question` or `auth`. `since` is when this began, and `began` when the program started to work, in milliseconds since 1970. All texts in it, and `title`, come from the program, so a client shows them as text.
- At most 128 programs can run in such terminals.

### Restarts after a reload

A client reconnecting to a running engine sees the existing containers. Reloading the [web tab that owns the engine](how-it-works/workspace.md#web-tabs) interrupts programs across connected tabs. The [Chrome extension](how-it-works/workspace.md#chrome-extension) can keep the engine running after the editor tab closes.

On a fresh start, wci applies the restart policies and brings back open [environments](#environments) and containers marked [`comesBack`](#standalone-containers). [Resume](using/saving.md#suspending-and-resuming) can instead continue programs from a compatible checkpoint.

- **Process cleanup.** An abrupt shutdown gives programs no guarantee of SIGTERM or time to remove lock files. [Write durability](machine.md#file-storage-and-write-durability) depends on when the data reached storage. Stop the container first if its program needs to shut down cleanly.
- **Process IDs.** The first process starts as PID 1. wci initializes the container's PID counter to a value from 300 to 30,299. The kernel increments it before assigning the next number, so the next ID ranges from 301 to 30,300. This reduces the chance of reusing a PID from a stale lock file.
- **Repeated failures.** After two consecutive unexpected shutdowns during automatic restarts, wci skips automatic restarts once. It checks every ten seconds whether startup has finished before clearing the counter. Affected containers report *stays off, because Cauldron broke twice right after starting it* in `State.Error` until started again.
- **Clean shutdowns.** The web page records a clean close on `pagehide`. An engine crash or browser termination can leave no record. A manual reload can still count as clean if the engine has stopped responding.

### Saved states and recovery

Use [Suspend and Resume](saving.md#suspend-and-resume) to continue running programs from a compatible local checkpoint. [Backup and restore](saving.md#backup-and-restore) saves files and settings in a downloadable archive. The archive excludes running processes and local checkpoints.

The runtime has [internal snapshots](machine.md#saving-and-restoring-machine-state). The browser engine returns 404 when the editor requests `GET /cauldron/v1/state`. The CLI's `moment-*` commands are unavailable on this engine.

### Bridge status and port forwarding

[Networking](networking.md) describes the available routes. Scry handles supported web requests. The optional [cauldron-bridge](installation/bridge.md) supports other connections and binds ports on the computer running the browser.

| Request | Purpose |
|---|---|
| `GET network` | `bridge` is the connection state or null when disabled. `refused` lists current published port failures and the last 100 other refusals, oldest first. Connecting the bridge clears the other refusals. `origin` is the address of the page with the engine, which cauldron-bridge has to allow (`--origin`), or null outside of a browser. `own` says whether the server of the page has started a bridge. `ports` has all TCP ports that lead into containers. `requested`, when present, lists requested forwards by `container` and `port`, even when nothing listens. `unsaved: true` marks a failed save that the machine could not undo. With `stream=1`, JSON lines: everything now, and again after each change |
| `POST network` | `{"bridge": {"token": "..."}}` turns the bridge on, and `{"bridge": null}` off. With `url`, it is at another address than `ws://127.0.0.1:22853/`. `{"bridge": {}}` is the one that the page's server has started. Status 501 means that this machine cannot use a bridge |
| `POST network/open` | `{"container": "ID", "port": 5432}` opens a port of a container on this PC and in previews, whenever a program listens there. This stays, also when the container or the page starts again. The answer is the number to use: `{"hostPort": 5432}`. After 100 saved forwards, another gets status 409 |
| `POST network/close` | The same, to close it again |

- **The bridge of the page's server** is on from the start, and needs no token. What a client chooses instead, also `null`, still counts when the page comes back. `own` in `bridge` says whether it is this one, and `url` is then null.
- **`status`** of the bridge is `connecting`, `on` or `off`. If it is off, `problem` says why, for example `unreachable` or `wrongToken`, and `message` says it for people. `POST` does not wait for the bridge, so a client follows the state after it.
- **It stays on.** Cauldron remembers the address and the token, and connects again when the page comes back. No answer has the token.
- **A port** has the `container`, the `port` that the program listens on, and the `hostPort` outside. They only differ if somebody has asked for that, or if another container has the same number. `openedBy` is `settings` for what the container publishes, `request` for `network/open`, and `program` if somebody works in the container. The last two are only in the list while a program listens.
- **`onThisPc`** is `open` when the bridge is listening and `inUse` when another program holds the port. It can be `off` when there is no bridge connection or when a connected bridge lacks permission to bind the port. A full local build supports [previews](networking.md#app-previews) in all three cases. On a static site or in the Chrome extension, Preview requires a connected bridge, `onThisPc: "open"` and no TCP `portInUse` refusal for the matching container and host port. Docker's `start`, `restart` and `containers/json` responses list reported failures to bind published ports as a JSON array of messages in `x-cauldron-warnings`, so `off` from a disconnected bridge alone produces no warning.
- **A refusal** describes the problem in `message` and suggests a remedy in `advice`. For binding failures, `refused` lists only current failures of published ports. A `portInUse` entry can mean that the port is busy or that the bridge lacks permission to bind it. Match `container`, host `port` and `protocol` (`tcp` or `udp`) and read the message for the cause. A UDP refusal does not block Preview. With the `reason` `noNetwork`, the PC itself does not reach anything. These go away when the browser says that there is a network again.

### Files

Paths are absolute, in the container `container=ID`, in the volume `volume=NAME`, or on the [host](#host-files) with `host=1`. A container does not have to run.

| Request | Purpose |
|---|---|
| `GET files?container=ID&path=/etc` | What is in the folder, as a list |
| `GET files/stat?container=ID&path=/a.txt` | One file or folder, as in the list. With `follow=1`, a link stands for what it leads to, and `path` says where that is without any links |
| `GET files/content?volume=NAME&path=/a.txt` | The contents of a file |
| `POST files/content?...` | Writes a file, and creates it if needed. It keeps its permissions, and a new one gets those of `mode=600`, or 644. The bytes are the input of an [upload](#uploads) |
| `POST files/archive?...` | Unpacks a tar archive into a folder that is there. It is the input of an [upload](#uploads), and can be compressed with gzip. Everything belongs to the owner of the folder then |
| `POST files/folder?...` | Creates a folder, and the ones above it. It is no error if it exists |
| `POST files/move?...&to=/b.txt` | Renames as on Linux. With `overwrite=0`, an existing destination gives 409. With `overwrite=1` a nonempty folder can also be replaced. Explicit replacement of the same file gives 400 |
| `POST files/copy?...&toVolume=NAME&to=/b` | Copies a file or folder, also to `toContainer`, `toVolume` or `toHost=1`. Permissions, links and dates stay. Names inside folders and link targets keep their original bytes, even outside UTF-8. A copy inherits the owner of the destination folder. With `overwrite=1` a complete copy replaces the old one, otherwise an existing name gives 409. With `move=1` the source goes only after the copy is checked. Replacing the source itself gives 400 |
| `POST files/merge?...&toHost=1&to=/b&suffix=old` | Copies everything from a folder that is not in the one of another place yet. If something else has the name there, both stay, and the copy is `NAME.old`. The answer has how many it has `copied`, and those with a new name in `beside`. The second time, it does nothing |
| `GET files/archive?...` | A file, or a folder with everything in it, as a tar archive |
| `DELETE files?...` | Removes a file, or a folder with everything in it. With `checkMounts=1`, returns 409 before removal if the entry or a child is mounted. Editor moves and replacements also check the entries they would remove |
| `GET files/changes?volume=NAME` | Which folders change from now on, as JSON lines until the client leaves |

`files/content` follows links for both reads and writes. A relative target starts in the folder that contains the link. In the target, `..` goes up one folder after following any earlier links.

Mount checks use the selected container's view. A volume opened on its own has no mounts inside it.
If the machine cannot check a container, the editor operation fails before staging a copy.
Each rename and removal checks its own view again. If a mount blocks source removal after a replacement, the error gives the name holding the old destination.
If the result of an exchange is uncertain, inspect both names in the error before retrying.

Status 404 means that there is no such file or container. If a file is in the way of a folder or the other way round, the status is 409.

A line of `files/changes` is for example `{"paths": ["/src", "/"]}`. These are folders, and never files: something directly in them is new, gone, renamed or has other contents, no matter who did that.

- The first line comes at once and has no paths. Whoever lists the folders after it misses nothing.
- There are at least 150 ms between two lines. If more than 100 folders have changed, the line is `{"paths": null}`, and everything can be different.
- With `files=1`, each line has `entries` instead: `{"entries": [{"kind": "added", "path": "/src/a"}]}` (`added`, `changed`, `deleted`, or `moved` for a moved-in folder that the client walks with its own excludes), up to 16,384 entries per batch. When a batch exceeds 16,384 entries, the kernel keeps deleted names up to 16,384 and sends `{"entries": null, "deleted": […]}`; only if deleted names also exceed 16,384 does it send `{"entries": null}` with no names left. The first line is `{"entries": []}`.
- With `container=ID`, the paths are as in the container, with its volumes. What is only in memory, such as `/proc` and a `tmpfs`, is not in it.
- The stream ends when the container or volume is removed or the runtime restores a snapshot.

### Programs in containers

`POST connect?container=ID&port=9229` connects to a program that listens on 127.0.0.1 or on all addresses in the container. The port does not have to be published, and the program sees a client from its own container. The request needs `upgrade`. After that, both sides send plain bytes. If no program listens, the status is 502 and the error has the `code` `ECONNREFUSED`. If the container does not run, it is 409.

`POST listen?container=ID&path=/tmp/editor.sock` is the other way round: it opens a Unix socket in a container that runs, and the programs there connect to the client. A debugger waits like this for the programs that it debugs. The answer is a stream with one line of JSON for each piece of news, and the socket is there until the client ends it, or the container ends.

- The first line comes when programs can connect: `{"path": "/tmp/editor.sock"}`. If there is a socket at this path already, the new one takes its place. Any other file there is an error.
- `{"connection": 7}` means that a program has connected. `POST connect?container=ID&connection=7` takes this connection, once and with `upgrade` as above. When the answer ends, those that nobody has taken end with it, and all others go on.
- Only the user of the container can connect, or the one in `user`, such as `node` or `1000:1000`. Root always can.
- With `port=0` instead of `path`, it is on a free port of 127.0.0.1, and the first line says which one: `{"port": 32768}`. Every program in the container can connect, as to any server there, but no program of another container that shares its network: for those, nobody listens at this port. Another number asks for this port. If somebody has it, the status is 409, and the error has the `code` `EADDRINUSE`. It does not open on the PC, also not where people work.

`POST exec/ID/kill?signal=SIGINT` sends a signal to a program from Docker's `exec`. Docker has no request for this. Without `signal`, it is SIGTERM, as for the command `kill`. If the program does not run, the status is 409.

### Uploads

A `request` message can only carry JSON. Requests with other contents set `upgrade`, and send the bytes as the input of a connection that goes both ways. After the end of the input, the server answers with JSON in the body, and ends it. The status is always 200 by then, so an error is in the text: `{"error": "There is no space left"}`.

### Compose projects

wci reads Compose files and runs projects itself, so the editor and `cauldron compose` do exactly the same. It uses the names, labels and network aliases of Docker Compose. Every command of Docker Compose has a request with its name, `POST projects/up` for example, and the flags are in the body in camel case. Their defaults and their messages are the ones of Docker Compose.

```json
{"project": {"container": "3f1c9e", "folder": "/work/shop", "profiles": ["debug"], "environment": {"TAG": "2"}},
 "services": ["web"], "detach": true, "forceRecreate": true}
```

`project` says where the files are ([Project files](#project-files)), and has the options that belong to all commands: `files`, `directory`, `name`, `profiles`, `envFiles` and the variables of the shell. For commands that only need what exists, such as `stop`, `logs` and `down`, `{"name": "shop"}` is enough.

`contents` replaces files for one request. The editor sends what is not saved yet this way, and the command sends its standard input as the file `-`.

A client that has accounts for registries sends them in the header `X-Registry-Config`, as for Docker's `build`: base64 of `{"registry.example.com": {"username": "me", "password": "..."}}`. For Docker Hub, the address is `https://index.docker.io/v1/`. wci only sends an account to its own registry, and does not keep it after the command.

| Request | Answer |
|---|---|
| `GET projects` | All projects with their containers. With `stream=1`, JSON lines: the complete list now, and again after each change |
| `POST projects/check` | Everything that is wrong with the files, with line, column and field, and an outline of the services. An editor sends it while people type. Stops after 5 s with status 504 |
| `POST projects/config` | The project in its normal form, as YAML or JSON |
| `POST projects/ps`, `images`, `volumes`, `top`, `port` | What the commands print, as data |
| `POST projects/logs` | The output of containers, as the events `log`, `container` and `end` of an [operation](#operations). It ends when the client leaves or nothing more can come |
| `POST projects/events` | What happens to the containers, as JSON lines, until the client leaves |
| `POST projects/exec` | The ID of a program that is ready to start. The client connects to it with Docker's `exec/{id}/start` |
| `POST projects/create`, `up`, `start`, `stop`, `restart`, `pause`, `unpause`, `kill`, `rm`, `down`, `scale`, `pull`, `build`, `run`, `wait`, `watch` | An [operation](#operations) |

The other commands need nothing from wci: `attach`, `cp`, `stats`, `commit` and `export` find the container with `ps`, and then use Docker's API.

If something is wrong with the files, the status is 400, nothing has happened, and the answer has the same `problems` as `check` next to the `message`. The `message` is for a terminal: it has the words of Docker Compose, with the names of the files. The `problems` are for an editor, and say the place instead. Warnings are events of an operation, and a part of the answers of `check` and `config`. All other answers have them in the header `X-Cauldron-Warnings`, as a JSON list of texts, also those that say what is wrong.

#### Operations

The answer to a command that changes something is a stream of events, as JSON lines. The first has the type `operation` and the ID of the operation. The last has the type `end` and the code that the command returns.

**An operation belongs to wci and not to the client.** It goes on when the client leaves, and every client can read along:

| Request | Purpose |
|---|---|
| `GET projects/operations` | The operations that go on, and the last ones that have ended |
| `GET projects/operations/{id}` | Everything that has happened in it, and then what happens. `tail` is how many lines of output each container starts with |
| `POST projects/operations/{id}/interrupt` | What Ctrl+C does. It ends the operation. For `up` with output, the first time stops the containers, and the second time kills them. Unlike in Docker Compose, their output goes on until they have stopped |
| `POST projects/operations/{id}/answer` | `{"question": 1, "yes": true}` answers a question |

| Event | Meaning |
|---|---|
| `progress` | Something has a new state: `Container shop-web-1`, `Creating`, `working`. Events with the same `id` share a line on the screen. Layers of an image have a `parent` |
| `build` | News about the image of a `service`: the steps of its Dockerfile, and what they print. One line of the answer to `POST /cauldron/v1/build`. A command can build several images at the same time. The names of the steps start with the service then, as in `[web 2/4] RUN make`. `now` is the step that is at work after this news, since when, and the last line that it has printed. So a display with one line for each image does not have to add up anything |
| `message` | What Docker Compose writes as a log line, for example that a variable has no value |
| `question` | Nothing goes on before the answer. wci only asks if the request has `ask`. Otherwise it takes the default, or yes if the request has `yes` |
| `answer` | Somebody has answered the question, so that other clients can stop asking |
| `attach`, `log`, `container` | The output of containers, and when they stop or start again. A `log` with the name `#watch` and without a `container` says what `watch` or `up` with `watch` does |
| `ready` | `run` has prepared a container. The client attaches to it and starts it, with Docker's API. With `detach`, wci has started it already |

- **A container that runs is only replaced if the new one can have its ports.** Otherwise `up` ends with the usual error before it changes anything. The event for that container has `"isKept": true`. Docker Compose removes the old one first, and then has none.
- `up` downloads and builds all images before it creates anything, as in Docker Compose. With `early` and `detach`, a new service only waits for its own image and its dependencies. If another image cannot be had, what runs already goes on. With `patience`, a number of seconds, a container that is unhealthy can still get ready for so long after its start. Without it, those that wait for it give up at once. Dev environments wait for five minutes, because databases start slowly here.
- `up` without `detach` goes on until all of its containers have stopped, as in Docker Compose. It reads their output from their logs, so a slow client never holds up a program or another client.
- `up`, `create`, `start`, `restart`, `scale` and `run` change a project one after the other. The next one can begin as soon as the one before it only shows output, or only waits for `run`'s client.
- `stop`, `kill`, `down` and `rm` with `stop` do not wait. For a whole project, they end an `up` that is still creating or starting containers.
- For single services they leave the `up` alone. So do `pull`, `pause`, `unpause` and `wait`.
- `wait` tells with a `message` how each container has ended.
- `watch` ends when the last client that reads along leaves. Nobody would know otherwise that it still copies files. For the same reason, a project only has one `watch` at a time. An `up` with `watch` goes on, like any other `up`. With `"stays": true`, `watch` goes on without a client until the containers stop. A new one takes its place, and it rests while somebody has typed `watch`. Files that have changed after `since` count as well.

### Environments

A [development environment](using/environments.md) pairs a working container with a volume for project files. For example, `shop` uses the container `shop-dev` and the volume `shop`. wci identifies them by their labels.

| Label | Value |
|---|---|
| `cauldron.environment` | Its name |
| `cauldron.environment.folder` | Where the project is in the container |
| `cauldron.environment.source` | What it was made from, as JSON |
| `cauldron.environment.configuration` | The file that said what it needs, from the project's folder |

So `docker rm` removes the container, and the environment stays in the list with its files alone. It does not come back by itself then. It is gone when its volume is gone, too. Only an environment that has no files yet is nothing but an entry in the list.

| Request | Answer |
|---|---|
| `GET environments` | All environments. With `stream=1`, JSON lines: the complete list now, and again after each change |
| `GET environments/sources` | What `from` can have: `["git", "folder", "image", "template", "volume"]` |
| `GET environments/templates` | The usual ways to begin with an empty folder: `[{"id": "python-node", "title": "Python and Node.js", …}]` |
| `POST environments/create` | Makes one: `{"from": {"git": "https://github.com/acme/shop"}}`. With `"filesOnly": true`, it only gets the files and says what they need. `open` does the rest. With `"runsOnly": true`, the project [runs services only](#running-services-only) |
| `POST environments/look` | What files start, and what they need, before anything runs. Projects cannot send this request. See [Running services only](#running-services-only) |
| `POST environments/open` | `{"name": "shop"}` goes on with whatever is missing: the files, a container, a program that does not run, or a command of the project that has failed. With `"containers": ["api"]`, it only starts these, from the newest files, and what waits for them. With `"work": true`, a project that only runs gets `shop-dev`. With `"take": ["shop_data"]`, it first gets these volumes, which [an earlier project has left](#retained-project-volumes). `madeUp` are the passwords that nobody has chosen, `{"DB_PASSWORD": "…"}`: they are [kept with the data](#storage-usage) |
| `POST environments/left` | Whether an earlier project with this name has left data. Projects cannot send this request. See [Retained project volumes](#retained-project-volumes) |
| `POST environments/stop` | Stops all its containers. The next `open` also starts those again that somebody has started in a terminal of the project, if they ran |
| `POST environments/rebuild` | Makes `shop-dev` again, and the other containers if something about them has changed. The files stay, and what tools keep in `~/.cache`. The old one goes when the image for the new one is there. An image that the project has built itself goes once a newer one has its name and no container uses it. `open` does the same. With `noCache`, the image of `shop-dev` is looked for again, no build uses earlier steps, and the cache is empty |
| `POST environments/ask` | `{"name": "shop", "need": "~/.npmrc"}`: the person wants to give the project one of its `needs` now. Cauldron's window asks for it, and the answer comes after theirs: the need with its new `state`, or 403 after a no. Nothing starts because of it. Programs of `shop-dev` have it from then on, and other containers when they start again. Projects cannot send this request |
| `POST environments/rename` | `{"name": "shop", "to": "tea"}`: its volumes and its folder get the new name, with everything in them, and what people have allowed stays. Its containers are removed, and made again if it ran. In the list, `was` is the old name. A name that is taken gets the status 400 |
| `POST environments/changes` | `{"name": "shop"}`: what exists only in the project's files here (changed or new files, collapsed ignored entries, unpushed commits and stashes, or `otherChanged` when a folder copy changed without newer timestamps), with two sums over the full list (`namesSum`, `allSum`), or `unknown` with the reason if it could not be checked. Projects cannot send this request |
| `POST environments/rm` | Removes its containers and networks, and with `"volumes": true` also the files and the data of the other containers. With `"files": true`, the engine removes the files and [keeps the data](#retained-project-volumes). With `"files": true` (and without `"volumes": true`), `"seen": {"sum": "…", "namesOnly": false}` makes the engine check the state after stopping the containers and refuse (restarting them, with any failures in `restartErrors` on the error `step`) if the files changed or could not be checked; passing `seen` otherwise returns 400. Whatever somebody has started in its terminals goes in the same way, also other Compose projects |
| `GET environments/operations`, … | The same as for projects |

`from` has one of these:

| Source | The files |
|---|---|
| `git`, and maybe `branch` | wci clones the repository into a new volume, with `git` in a container that goes away afterwards. The address can also be the one of a page on GitHub or GitLab, for a branch, a pull request or a folder. With a folder, or with `path`, only this one is the project: it opens in `/workspaces/shop/samples/web`, and the rest of the repository is around it |
| `image` | The folder of the project is empty. If the image has files in its working directory, that is the folder, and the volume gets a copy of them |
| `volume` | They are there already |
| `template` | None. The ID is a language, or several with a hyphen between them, such as `python-node`. `shop-dev` has the tools for them, and for whatever the files need later. `linux` is Debian with Git |
| `folder` | The client brings them. `create` makes an empty volume and ends. Then the client sends a tar archive to `POST files/archive?volume=shop&path=/`, and `open` does the rest. The name of the folder is only for people |

**What an environment consists of** comes from the files of the project:

- **A Compose file** means other containers. Its services run next to `shop-dev`, in the Compose project `shop`, and nothing about them differs from `cauldron compose up`. `shop-dev` is in their networks, so `db` is the database there as well. In the folder of the environment, `docker compose` always means this project, unless somebody names another one with `-p` or `COMPOSE_PROJECT_NAME`. In every other folder it is what Docker makes of it: a project with the name of that folder. No other file can take over the containers or volumes of `shop`, not even with `-p shop`. If the environment has no Compose file, and containers from another folder still have its name because an older version made them, that folder keeps the name.
- **`shop-dev` has the tools for all languages of the project.** They come from the base images of the services that are built from its files, from the first stage of a `Dockerfile` without a Compose file, and from files such as `package.json` and `pyproject.toml`, also in the folders of the first level. For one language, that is its image: `node:22-slim` if `.nvmrc` says 22. For several, wci builds an image from theirs. If this fails, `shop-dev` gets the image of the first one, and its row says why.
- **A repository with many projects:** if nothing at its top says what it needs, and at least two of its folders have a Compose file, `shop-dev` is Debian with Git and nothing is installed.
- **The packages are installed** with the command that the project's files ask for, such as `npm ci`, `pnpm install` or `uv sync`, one after the other. `shop-dev` keeps running if one of them fails, and `open` tries it again.
- **The files belong to the user of the container** if that is not `root`: a new container gives them to that user.
- **Rules under `develop.watch`** work without a command: what somebody changes gets to the containers.
- Each command in `start` records its source in `from`, either a project file or the image label `devcontainer.metadata`. Older records omit `from`. The environment's `configuration` can name a different file.
- **[`.cauldron`](cauldron-file.md)** comes before all of this. `start` of the environment has the commands under `run`, as soon as its `setup` has worked. `needs` has what people have to bring along, with a state: `given` if `.env` has it, `default`, `allowed` if the project may use what the person has, `offered` if the person has it and nobody has said yes, `skipped` if somebody has said that it works without, and `missing`. `from` is the file that says it. Nobody is asked for something with `isOptional` until they want to give it, with `POST environments/ask`. If something is not there, there is one [question](logins.md#project-requirements) for all of it. In the meantime, `shop-dev` opens and its `setup` runs, and only the services wait that use it: `lacks` in their rows has the names. The commands under `run` wait as well. If nobody can be asked within ten seconds, nothing starts, and the error has all names. `"ifMissing": "refuse"` in `create`, `open` or `rebuild` does that at once, and `"warn"` starts everything with a message.
- **Open environments [restart with the engine](#restarts-after-a-reload)** unless explicitly stopped. Of its containers, those run again that ran before, also the ones that somebody has started by hand. The others stay as they were. If somebody was in the middle of making or opening it, that goes on. The first request for environments begins an `open` for each of them, and only then gets its answer. An environment whose `shop-dev` was off stays off, also if it was stopped with `docker stop` or has ended by itself. If the engine ends during that, for example because the PC has not enough memory, the environment stays off until somebody opens it.
- **`off` says that nobody can work in it,** because `shop-dev` does not run and nothing is about to start it. It has `since`, and `why`: `stopped`, `ended` (with `exitCode`), `memory`, `engine` or `removed`. If somebody has typed the command in a container, `from` is its name. During an operation, `off` is null, so a restart or a rebuild is not a stop.
- **Some containers do not start with the others.** `starts` in their row is `onDemand` or `byHand`. The rows of all others do not have it.
- `devcontainer.json` comes after `.cauldron` and before the rest. `image`, `build`, `features`, variables, the user, volumes under `mounts`, and the commands for a new container and for each start work. Without a command, nothing is installed. `initializeCommand` runs before each new container in one of its own, on `debian:stable-slim`, with the files of the project and its rights, and never on the PC. If it fails, that is only a message. `leftOut` names what Cauldron leaves out, and so does a message: `[{"from": ".devcontainer/devcontainer.json", "parts": ["runArgs --gpus all", "the settings of VS Code"]}]`. This is so for settings, and for what every PC has but no browser: its screen, its devices, a whole home folder. `${localEnv:NAME}` without a default and a file of the home folder, as in `source=${localEnv:HOME}/.aws`, are [`needs`](cauldron-file.md#needs-for-variables-and-files) with `isOptional`: nothing is read from this computer, and the person can give them. Until then, the variable is not set and the file is not there. What the label of an image says does not lead to a need. The page of the project shows it. Those of `runArgs` that a container here can have count, and the others, such as `--gpus` and `--network`, are named one by one. A file of `--env-file` does not have to be there. `workspaceFolder` is where the project is in the container (`working_dir` in `.cauldron`), so `folder` of an environment is known for sure when it has a `volume`, or for files from the PC when it has a container. `${localWorkspaceFolder}` and its like mean that folder, too, `${containerEnv:NAME}` in a variable is what the image has under this name, as in `"PATH": "/opt/bin:${containerEnv:PATH}"`, and `mounts` can have files of the project as their source. **The label `devcontainer.metadata` of the image** counts as well, for every container to work in: it often names the user. What the files of the project say counts more, and the commands of the image run first.
- **`dockerComposeFile`** takes the place of the Compose file in the project's folder. The container to work in stands where `service` would be, as with [`dev.service`](cauldron-file.md#dev-container-settings), with the variables, volumes and names of that service. The project is where that service has mounted it. With `../..:/workspaces`, which mounts the folder with all projects on a PC, it is at `/workspaces/NAME`. Services that `runServices` does not name, and that no other one needs, get `"starts": "byHand"`. `leftOut` has what the container cannot take over from the service: `privileged`, `devices`, mounts of the PC, and a command that does more than wait. If there is a `.cauldron` file, or somebody only runs the project, the Compose file in the project's folder counts.
- **`features`** are scripts that add something to the image of the container to work in, such as `ghcr.io/devcontainers/features/node:1`. Both `devcontainer.json` and `dev` in [`.cauldron`](cauldron-file.md#dev-container-settings) can name them. wci downloads them, with those that they need, and builds an image on top of the other one, in which each has a step of its own. `features` of an environment has their full names before the first one is downloaded, and the page of the project shows them, because they run as root in the build. If one cannot be installed, the container has all others, without those that need this one, and its `problem` says why. The script of a feature can also end without an error although a download has failed, and then nothing of it is there. So wci looks in the new container for the folders that the feature adds to `PATH` in its `containerEnv`. If none of them is there, that is a message and no failure. `imageProblem` of an environment has the `text` in both cases, with the missing folders as its `detail`, and also if the project's own image could not be built. The page of the project shows it, with a button for a rebuild with `noCache`, because the cache would bring the same image again. If a command fails after that, its `problem` begins with the first one, which is often the reason.
- **`extensions`** of an environment are the IDs of extensions of VS Code that `devcontainer.json`, its features and the label of the image name. The engine installs none of them.
- **`userEnvProbe`** is there if `devcontainer.json` or the label of the image has it: which start files of the person's shell count for programs that no shell starts. The engine asks the shell before the setup commands of a dev container, and the editor does as it says for extensions, tasks and agents. Without it, that is `loginInteractiveShell`, as in the standard.

**What happens** comes as the events of an [operation](#operations), with three more:

- **`containers` has one row for each container,** and comes again after each change: `shop-dev` first, and then the services in the order of the Compose file. The first of these events comes as soon as the files are there. A row has a `state` (`waiting`, `working`, `running`, `done`, `failed` or `stopped`) and a `text` for people: `downloading postgres:17`, `step 4 of 5: npm ci`, `waits for db`, `healthy`. `since` is when this text has begun to be true, `current` and `total` are the bytes of a download, `parts` are its layers or the steps of a build, and `line` is the last line that a build or a command has written. The list has the same rows, as they are now.
- **`problem` says what is wrong with a container:** a `text`, the end of its `output`, and the `range` in a file of the project if there is one.
- **`problem.missing` is a file that the project needs and that is not in its repository,** usually `.env`, with the name of its `example`. It is there from the first list on. Everything that does not need the file goes on in the meantime, also the builds and downloads of the containers that do. As soon as the file is there, the operation goes on by itself. If it is only a copy of the example and values are empty there, somebody has to save it first. Any other operation for the same environment ends this wait.
- **`environment` means that somebody can work now.** It has the environment as in the list. Commands and services come after that.
- **`step` says what goes on, for people:** `{"step": "files", "status": "working", "text": "Cloning github.com/acme/shop", "current": 40, "total": 100}`. The steps are `files`, `configuration`, `image`, `containers`, `commands` and `services`, but only those that are needed. The last two can go on at the same time. A step that has failed can have a `reason` if a client can do something about it: `login` and `branch` for a repository or an image, `network` if the server cannot be reached.

The rest:

- **Every change goes on when the client leaves.** `stop`, `rebuild` and `rm` end what still goes on for the same environment, and `open` waits for it.
- **The end is an error** if a container or a command does not work. What works stays, and `open` tries the rest again.
- **`took` is how long it took** until everything ran, in milliseconds, without the time in which wci has waited for a file. `text` is what people should know first about an environment, in a list of them: `needs .env`, `is made: step 4 of 5`, `api: ended with code 1`.
- **An empty project gets containers from its files, too.** With `image` or `template`, a `compose.yaml` that somebody writes later counts from the next `open` on. The packages of the project are only installed in a new container, because whoever has added one has installed it already.
- **If an image cannot be had,** nothing stays.
- **If the files cannot be had,** the environment stays in the list with its `source` and without a `volume`, and `operation.error` says why. `open` tries it again, and can bring a `login`. If somebody ends the clone, nothing stays.
- **A `login` for a private repository** is `{"username": "me", "password": "a token"}`. wci uses it once and does not keep it. It is not in a label, not in the repository, and not in the list. The same holds for a password in the address.
- **Without a `name`, it comes from the source.** If it is taken, the next number is added, and a `message` says so. The first event has the final name. A name is taken by an environment, a Compose project, a volume, and by the containers `shop` and `shop-dev`.
- The container gets Docker's socket, but only reaches [its own project](#project-access-limits) with it. `dev` in a `.cauldron` file can mount files and volumes of the project, and nothing else. `stop` and `rm` also count for containers that somebody has started in a terminal of the environment.

#### Running services only

To run Compose services without a dev container, set `"runsOnly": true` in `create` with `git` or `folder`. It is an environment like the others: the same rows, the same operations, and the same volume for the files. But there is no `shop-dev`, no package is installed, and the `dev` part of a `.cauldron` file does nothing. `runsOnly` is also in the list.

- **`open` with `"work": true`** adds `shop-dev`, and everything that runs goes on. From then on, it is a project like any other. If a container has the name `shop-dev` already, the status is 400 and nothing has changed.
- **`rebuild` applies a change to the file, and to the files of its builds.** It builds again, as `docker compose up --build` does, and only containers that are different now are made again. `applied` in the list says when that was done last, and `configuration` which file it is.
- **Without a Compose file or a `.cauldron` file,** nothing can run, and the operation says so.

`POST environments/look` has one of two bodies. With `{"files": {"compose.yaml": "services: …", "api/Dockerfile": null}}`, the files are not in wci yet: each path has its text, or null if only its name matters. `{"name": "shop"}` is for a project whose files are there. Nothing is downloaded, built or kept. The answer:

| Field | Contents |
|---|---|
| `name` | What the files call the project, or null |
| `file` | The first file: `compose.yaml` |
| `mistake`, `range` | Why nobody can read them, and where. Then everything else is empty |
| `containers` | One entry for each: `name`, `image` or the folder of its `build`, `starts` (`always`, `onDemand` or `byHand`), `waitsFor`, the names of its `volumes`, and its `ports` with the numbers `inside` and `outside`. Its own `outside` has the paths that it gets of Cauldron's own files, such as `/var/run/docker.sock` |
| `absent` | What the files name and what is not there: a `kind` (`folder`, `file`, `variables` for a file with variables, or `variable`), its `name`, an `example` that is there, and the `containers` that need it. If it is not `isRequired`, everything starts without it: Compose makes an empty folder for a volume, and a variable is empty |
| `needs` | What people have to bring along, as `.cauldron` says it |
| `hasWork` | `.cauldron` also describes a container to work in |

#### Retained project volumes

`POST environments/rm` with `"files": true` and without `"volumes": true` removes the project files and records their source in the `cauldron.left` label on retained data volumes. A later `create` from Git that proceeds automatically under the same available name can take those volumes without a prompt if the repository address, branch and folder match. For a different source, automatic creation chooses the next free name. A `message` reports the choice in either case.

Clients that ask the user first can call `POST environments/left` with the requested `name` and the same source in `from` as for `create`. The engine looks for unused Compose volumes with no current owner. It returns null if it finds none. Otherwise the response has these fields.

| Field | Contents |
|---|---|
| `project` | The name of the earlier one: `shop`, also if the new one is `shop-2`. The new one needs this name to use the data |
| `volumes` | The `name` of each, and `volume`, which is what the Compose file calls it |
| `from` | Where the files of the earlier one came from, or null if nobody knows. That is so for whatever `docker compose` has made |
| `isSame` | All retained volumes agree on the source and it matches the new one. Git sources must match in address (ignoring trailing slashes and a final `.git`), branch and folder. Sources without a Git address need the same explicitly supplied `mark`. |
| `free` | A name for the new one if it begins empty |

- **A `mark` is for files without an address.** Whoever sends a folder can write one into `from`, for example a sum of everything in it. The engine only compares it. The name of a folder says nothing.
- **`open` with `take`** transfers the selected volumes. It refuses volumes that still belong to a project. A Compose file that tries to use a protected volume without a transfer fails with `already in use by another project`.
- **`docker compose up` in Cauldron's own terminal** works as with Docker: the volumes of a project with this name are used again.

### Standalone containers

The editor uses these endpoints to [run individual containers](using/containers.md) outside a project. By default, wci denies requests from programs in a project. **Everything in Cauldron** lifts this restriction.

| Request | Purpose |
|---|---|
| `GET look?image=nginx` | What the image says about itself: `name`, `config` with the fields of Docker's `ContainerConfig`, `isHere`, and `download` in bytes. If the image is not here, wci asks its registry, but for no layer. `platform` is as in Docker. The status is 404 if there is no such image, and 503 if nobody can be reached |
| `GET runs` | `runs` are those on their way, `endings` are containers that have ended with an error, `asked` has the variables that people had to set, and `comingBack` has the IDs of containers that were started with `comesBack`. With `?stream=1`, the complete answer comes again after each change |
| `POST runs/start` | `{ name, settings, platform?, asks?, comesBack? }`. Pulls the image if it is not here, makes the container and starts it. `settings` is the body of `POST /containers/create`. Answers at once |
| `POST runs/answer` | `{ name, variables, container?, finishedAt?, madeUp? }`. Sets the variables that a run waits for. `madeUp` are the names of those that nobody has chosen, see [Storage usage](#storage-usage). For an exited container, send the full ID in `container` and the exact UTC string in `finishedAt` from `endings`. The engine checks the name, ID and exit, applies the variables in place and starts that container. A later exit or a manual stop invalidates the answer. A failed start leaves the container, its files and volumes intact |
| `POST runs/cancel` | `{ name }`. Nothing is left, except for what is downloaded. Also takes away a run that has failed |

- **A run goes on when nobody looks at it,** also after the page was closed. As soon as its container has started, it is not in the list any more, and everything else is a matter of the container. If it could not start, the run stays with the state `failed`, and its container is gone, so that the name is free.
- **With `comesBack`, the container runs again when the engine starts,** unless somebody has stopped it or its program has ended by itself. A reload or a closed tab is not a decision to stop anything. Without it, only the restart policy of the container counts, as in Docker. `runs/answer` keeps the original restart choice. See [restart rules](#restarts-after-a-reload) for the one exception.
- **Each run has a `row`** like those in the `containers` of an [environment](#environments), and its `settings`. A retry uses the returned `platform` and `comesBack` when present, and `row.lacks` for the remaining `asks`. With `asks`, the image is pulled, and the run then has the state `waiting` until all these variables are set. They are in `lacks`.
- **`endings` say what is missing.** For a standalone container whose program exited with an error, wci reads only the last lines from that run. `names` are variables that these lines name and that are not set, and `lines` say something about the first one. Without any names, `lines` are the last ones, or those from its first error on if the last ones have none. This looks at how the text is written, and knows no image by its name. So it can be wrong, and nothing happens without an answer.

### Builds

wci reads Dockerfiles and builds images itself. It does not run BuildKit, but it follows it: in what a Dockerfile means, in the order of the steps, in the image's config and history, and in the words of errors and warnings. `cauldron build`, `docker build` and `build:` in Compose files are the same code.

| Request | Purpose |
|---|---|
| `POST /build` | Docker's request, with the files as an archive in the body. The answer looks like that of Docker's old builder |
| `POST /cauldron/v1/build` | The files stay where they are, in a container or a volume. wci only reads what the steps use |
| `GET /cauldron/v1/artifact?name=NAME` | Something in a registry that is no image, such as a feature: `{"digest": "sha256:…", "data": "…"}`, with its first layer in Base64 |
| `POST /build/cancel?id=ID` | Ends a build that has the parameter `buildid` |
| `POST /build/prune` and `GET /system/df` | The cache, as in Docker. `all` also removes what an image still uses, and `reserved-space` keeps the steps that were used last |

A build ends when its client leaves. What it had finished stays in the cache.

```json
{"context": {"container": "3f1c9e", "path": "/work/shop"}, "dockerfile": "docker/Dockerfile", "tags": ["shop"], "args": {"VERSION": "2"}}
```

The other fields have the names of the flags of `docker build`, in camel case: `contexts`, `target`, `labels`, `platform`, `noCache`, `noCacheFilter`, `pull`, `secrets` (the contents in Base64, by ID), `extraHosts`, `network`, `shmSize` and `check`. `dockerfileInline` is the text of a Dockerfile instead of a file. A context has a `container` or a `volume`, and a `path`. In `contexts`, it can also be an `image`, or an `archive`: a tar file in Base64, which can be compressed. Accounts for registries come in the header `X-Registry-Config`, as for [projects](#compose-projects).

The answer has one JSON object in each line, with the lists that `docker buildx build --progress=rawjson` prints:

| Field | Contents |
|---|---|
| `vertexes` | Steps. The first line about a step has its name, and a later one says when it started, that it is done, or that it was `cached`. `first_line` and `last_line` say where it is in the Dockerfile |
| `statuses` | Parts of a step, such as the layers of a base image |
| `logs` | What the programs print, in Base64 |
| `warnings` | What could be better in the Dockerfile, with the rule, the lines and a page about it |
| `image` | The last line of a build: the ID of the new image |
| `error` | The last line if something went wrong, with the lines of the Dockerfile, and the exit code of a `RUN` |
| `checked` | The last line of a `check`, which only looks for mistakes. It never downloads an image: it asks the registry for the config, and does not ask again for ten minutes. If no registry answers, warnings that depend on the base image are missing |

- **The cache.** A step is not done again if the same step had the same state before it and the same files: their contents, permissions and names, but not their times. For a `RUN`, also the values of the build arguments that it can see count, but not those of secrets. The cache survives the browser. Layers that an image also has take no room.
- **A base image for another processor.** If neither the Dockerfile nor the caller names a platform, and the base image is not there for the usual one, wci takes one that the machine can run, such as `linux/amd64`. The result is for that platform too. Whoever names a platform gets that one or an error.
- **Steps that do not need each other** run at the same time, and stages that the result does not need do not run at all.
- **`ADD https://…`** follows the rules for containers: it does not reach the user's own network, and on a web page, only sites that allow it. If a server sends an ETag, the file is only downloaded again when that has changed.
- **What wci does not have:** contexts from addresses and Git, `ADD` from Git, `RUN --mount=type=ssh`, `RUN --security=insecure`, more than one platform in a build, and attestations. Each of them is an error that says so.
- **Docker's own client** normally builds with its plugin buildx, which needs BuildKit's protocol. With `DOCKER_BUILDKIT=0`, or without the plugin, it uses `POST /build`. To buildx, wci answers `POST /grpc` with an error that says so. Without that answer, buildx would download BuildKit and try to run it in a container.

### Logins

`GET logins` lists entries and access decisions without returning stored secret values. Other responses can contain sensitive data. Keep those response bodies out of logs. See [Logins and secrets](logins.md).

| Request | Purpose |
|---|---|
| `GET logins` | `logins` has everything that belongs to the person, with the projects that may use it. `refusals` has what somebody has said no to, the newest first. `lock` is `none`, `open`, `closed` or `lost`, see below. With `stream=1`, JSON lines: everything now, and again after each change |
| `POST logins` | Adds one, or replaces the one with the same `kind`, `site`, `repository` and `name`: `{"kind": "git", "site": "github.com", "name": "ada", "secret": "..."}`. For `ssh`, `secret` is a private key as in `id_ed25519`, and without one, the engine makes a key. The answer has the public half in `key`. A name that is taken is an error (409), because nobody could get the old key back |
| `POST logins/variables` | `{"text": "A=1\nB=2"}` adds everything that a `.env` file has |
| `DELETE logins/ID` | Removes it, and takes it away from all projects |
| `POST logins/ID/allow` | `{"project": ID, "at": "github.com/acme/shop", "mayWrite": true}` allows it without a question. With `gives`, the project may also have the secret itself |
| `POST logins/ID/forbid` | `{"project": ID}` takes that back. With `at`, only for this place |
| `POST logins/unlock` | `{"key": "..."}` opens them, with 32 bytes in base64. Status 403 means that it is another key |
| `PUT logins/protection` | `{"protection": {"kind": "password", "salt": "...", "rounds": 2000000}, "key": "..."}`: from now on, this key opens the logins, variables and files. `kind` can also be `passkey`, with its `credential`, or `browser`. With `"protection": null`, they have no lock any more |
| `DELETE logins/protection` | Nobody has the key any more. Deletes the logins, variables and files of the person |
| `GET logins/questions` | What programs wait for now, as an array. With `stream=1`, JSON lines: all of them now, and again after each change |
| `POST logins/questions/ID/seen` | A window says this every ten seconds while it shows the question. After ten minutes of that, the question ends without an answer |
| `POST logins/questions/ID` | `{"allow": "project"}`, `"once"` or `"no"`. `login` says which one if several fit |
| `POST logins/programs/ID` | `{"container": "shop-dev"}`: somebody is about to start `claude`, `codex` or `opencode` there. The answer comes when the program can start, and there can be a question before. `{"login": "shared"}` means that it uses a [shared login](logins.md#agent-logins), and `own` that the container has its own, or gets one. A program in a container of a project can only ask for that one |
| `DELETE logins/refusals/ID` | After three times no, a project (`ID`) may ask again |

A question has the program that wants something, what it wants, and what fits:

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

- **Programs ask as long as somebody reads the stream of questions.** Without a reader, they get their error at once. So a client only reads it while it can show them.
- **`wants`** has a `kind`: `git`, `registry`, `ssh`, `variable`, `file`, `needs`, `act`, `access`, `project`, `unlock` or `text`. For `act`, `access` and `project`, see [Access](#access). For Git, `gives` is true if the program gets the token itself, and a client has to say so.
- **With a [lock](logins.md#local-credential-protection), `lock` is `closed` after each start of the engine,** and the list is empty. `protection` says how a page gets the key. The first program that needs a login causes a question of the kind `unlock`, and there is only one for everybody who waits. `POST logins/unlock` ends it, or the answer `no`. `lost` means that the browser's own key is gone, and the list starts again.
- **Without a login that fits, somebody has to sign in.** The answer then has it: `{"allow": "project", "signIn": {"account": "ada", "secret": "..."}}`. The engine tries it at the server first. `{"problem": "refused"}` means that the server does not accept it, and `"hidden"` that it does not open this repository. The question is still open then. Otherwise `problem` is null, and the login stays in the list.
- **For `ssh`, `login` can also be a key that was not there when the program asked,** because a client can add one while the question is open. Without a `serverKey`, `project` counts as `once`: nobody knows where the signature goes.
- **`text` is a question in the words of the program,** such as `Enter passphrase for key`, from SSH or an older Git. The program gets what somebody types: `{"allow": "once", "text": "..."}`. A program can say anything there. So a client shows the text as a quote, together with the container that has said it.
- **Who may do what:** people may do everything here. Containers can only ask, with the two requests below, with Docker's own (`/auth`, push and pull), or as an SSH agent. To see the questions, to answer them, to add, replace or remove a login, and to allow something, a connection has to be opened for this: `cauldron.connect({ canAnswer: true })`. Extensions of the editor do not have one, and get status 403.

From a container, for the programs in `/opt/cauldron`:

| Request | Purpose |
|---|---|
| `POST logins/git` | `{"action": "get", "text": "protocol=https\nhost=git.acme.com\n"}`: what Git says to a [credential helper](https://git-scm.com/docs/gitcredentials). The answer is the text for Git |
| `POST logins/askpass` | `{"text": "Enter passphrase for key '/root/.ssh/id_ed25519': "}` for `GIT_ASKPASS` and `SSH_ASKPASS`. The answer is what somebody has typed |

`POST logins/sign-in` is only for the machine's gateway, which signs in for Git: `{"address": "https://github.com/acme/shop.git", "write": true, "realm": "GitHub", "refused": null, "isSilent": false}`. The answer has the login itself, so everybody else gets status 403: programs, the page and its extensions. `refused` is the ID of a login that the server has just refused.

With `"isSilent": true`, they only use what is allowed already, and ask nobody. Status 403 means that somebody has said no, and 503 that nobody could be asked. `message` is a sentence for the one who sits in front of the program.

### Access

Manage [project access](using/settings.md#checking-project-access) from outside containers. A program in a container receives status 403 regardless of its project's grants.

`GET access/shop` returns what the project `shop` may use, by its name or its ID:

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

- **The lines** are in the order in which people see them, and a page can show them without knowing what they are. `states` has those that make sense for a line.
- **`POST access/shop`** with `{"id": "agents/change", "state": "always"}` changes one of them, and returns the new list. `{"id": "projects/blog", "state": "always"}` allows another project, by its name or its ID, and `never` takes that back. With `asks`, the person is asked when a program names something of it, with the kind `project`.
- **Everybody in the page can take something back,** but only a connection with `canAnswer` can allow more by itself. For all others, the window of Cauldron asks the person first, with the kind `access`, and the request waits: a project can bring an extension of the editor along, and this one could lift its limits otherwise. After a no the status is 403, 503 if nobody could be asked, and 409 if a project in the question has another name now or is gone.
- **After three times No,** there is a line `programs/questions`. It is `never`, and `asks` lets the project ask again.
- **`running`** are the containers of the project that go on whatever somebody takes back, without the one to work in.
- **`leftovers`** are volumes and networks that a person has taken back, but that a container of the project still runs with. They end when somebody stops the container.
- **`refused`** has the last 200 things that programs have tried in vain, the newest first. The same thing several times is one entry with a `count`. They stay until the project is removed.

**`POST access/ask`** is what the tools of an agent send before they change a container, with `X-Cauldron-As`:

```json
{ "agent": "Claude Code", "act": "run", "what": "shop-db", "command": "psql -l", "session": "a81f…" }
```

- **It waits until somebody has answered,** as for a login. The question comes with the others, and `wants` has `act`, `what` and `command`. The answer is 204, or 403 with a sentence for the agent. 503 means that nobody could be asked.
- **`act`** is `create`, `start`, `stop`, `restart`, `remove` or `run`. For `create`, `what` is the image, and otherwise a container of the project. One that is not there, or that people work in, is an error without a question.
- **`once` is for this one request.** `project` changes the line `agents/change` to `always`, and then nobody is asked any more. After a no, the same request gets a no for ten minutes, also through the socket.
- **`session`** is what the window calls the session of the agent. It comes back as `asker.session`, so that the window can say which one waits.
- **It does not do anything itself.** Programs in containers cannot use it, so that they do not ask in the name of an agent. For what they do with Docker's socket, there is the line `containers/docker`.

**A question of the kind `project`** has the other `project`, and the `thing` that a program wants of it: `{"kind": "volume", "name": "blog-data"}`, or a `container`, a `network` or a `port`. The answer is `project`, for all of the other one, or `no`; `once` is an error. Everybody in the project who wants something of the same other one waits for the same answer. Without a yes, the thing does not exist, as before. The question ends when one of the two gets another name or is removed, or when somebody changes the line in the meantime.

A question that comes from the socket has `"isSocket": true`, and `act` can also be `other`. The `command` is always there then, in the words of `docker`. `project` changes the line `containers/docker`.

## Client connections

- **Editor and panel:** requests and responses go over a message channel to wci. They have the same methods, paths and bodies as Docker's API. See [Messages](#messages).
- **Inside a container:** HTTP over the socket file `/var/run/docker.sock`. The terminal and dev environments have this file by default. There, every user of the container can use it, because many images have one of their own. Any other container gets it if it asks for the mount `/var/run/docker.sock:/var/run/docker.sock`, and only `root` and its group can use it, as in Docker. It opens every container, except in a project. See [Project access limits](#project-access-limits).
- **On a developer's PC:** `node core/web/daemon.ts --socket PATH` serves the engine to any Docker client.
- **During development:** through the development proxy below.

The engine reads and writes HTTP/1.1 itself, with connections that go both ways, bodies in chunks, and many requests on one connection. Whoever has a socket only passes bytes: `POST /cauldron/v1/http` over the message channel, with `upgrade` set, is one HTTP connection. With `?hosts=a,b`, requests need one of these names in the header `Host`. A TCP port has to use this, so that a web page cannot reach the engine through a name that leads to 127.0.0.1.

`attach`, `logs`, `exec` and `pull` stream their data. Clients must handle long-running responses and connections that go both ways.

Whoever is attached gets everything that the program prints. When a client of `attach` or `exec` does not read, the program waits, as in Docker, until the client reads again, its connection closes, or somebody kills the program. A client of `logs` never holds a program up: if it is too slow, it misses the oldest output. The container can be removed meanwhile, and both still get the rest.

### Messages

The editor and the panel do not use HTTP. A browser cannot use HTTP for connections that go both ways, and Chrome only allows six HTTP requests to one address at a time.

Every message has a `type` and the `id` of its request. The client chooses the `id`.

| Type | From | Other fields | Meaning |
|---|---|---|---|
| `request` | Client | `method`, `path`, `headers`, `body`, `upgrade`, `upload` | As in Docker's API. `upgrade` asks for a connection that goes both ways. With `upload`, the body follows as `data` and `end` |
| `response` | Server | `status`, `headers`, `input` | `input` is true if the connection goes both ways |
| `data` | Both | `data` | A piece of the response or of the input, at most 64 KB |
| `end` | Both | | No more `data` from this side. The other side can go on. If the server has ended, the client only goes on if the answer has the type `application/vnd.cauldron.socket`, as for `connect`. With all others, a program was there, and nobody reads the input any more |
| `more` | Both | `bytes` | The receiver has read this much, so the sender can send this much more |
| `cancel` | Client | | Stop this request |
| `error` | Server | `message` | There is no answer, or the answer broke off |

Each side can send 256 KB before it has to wait for `more`. Without that limit, a container that prints faster than the panel can draw would fill the memory.

The messages travel over a `MessagePort` to wci. During development they travel over a WebSocket to the proxy, at `/cauldron/v1/channel`. There, `data` is a binary message that starts with the `id` in 4 bytes, and all other messages are JSON.

## Development proxy

When testing Cauldron clients against Docker Engine, use only the [endpoints](#endpoints) and [container options](#creating-a-container) that wci supports. That API gives full control over the PC, so a small proxy sits in between. The proxy:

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

In the browser, [cauldron-bridge](installation/bridge.md) binds published ports on loopback, regardless of the address in the request. Docker's own default exposes ports on all interfaces. If a requested host port is already in use by another program on the computer, wci can still start the container. Check `ports` and `refused` in [`GET network`](#bridge-status-and-port-forwarding). A full local build can still open [Preview](using/networking.md#open-preview) through its server. A static site or Chrome extension requires the bridge to bind the port.

`HostConfig` has one field that Docker does not know. `"OpenPorts": true` is for containers that somebody works in, such as dev environments: whatever their programs listen on is open. [Networking](networking.md#ports) says more.

## Errors

Errors use Docker's format: an HTTP status and a JSON body such as `{"message": "No such container: web"}`.

---

[Technical reference](reference/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
