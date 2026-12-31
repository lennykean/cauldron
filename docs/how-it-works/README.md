# How Cauldron works

[Documentation](../README.md)

Cauldron puts the container engine and the programs it runs inside your browser. The VS Code editor is one client of that engine. The `docker` command in Cauldron's terminal is another. Both can start containers, inspect them and run commands in them, even on a computer that has no Docker daemon.

On the web, one tab runs the engine for all the tabs connected to that site. The browser extension runs a separate engine in the background. Each keeps its own images, containers and volumes in browser storage. That's why opening the extension can show an empty list while your containers are still running on the website.

Containers can talk to each other inside Cauldron. The optional [cauldron-bridge](network.md) program on your computer lets them reach outside servers and lets desktop apps connect to published ports.

## How Cauldron starts nginx

In the [nginx example](../using/containers.md#pull-and-run-an-image), you choose an image and publish a port. When you select **Run**, four parts of Cauldron work together to start the server.

1. **The editor asks for a container.** It sends the image name `nginx:alpine` and the port mapping to Cauldron's container engine, [wci](engine.md). The engine supports a [subset of the Docker API](../docker-api.md) that both the editor and the bundled command line use.
2. **The engine prepares the container.** It finds the image in browser storage or arranges to pull it. It combines the image defaults with your settings and asks the [runtime](../machine.md#runtime-components) to start the container.
3. **The runtime starts the image's entrypoint.** It sets up the mounts and network and assigns a browser worker to run the program. The image contains ordinary Linux executables. The browser can't run those directly, so Cauldron's [CPU emulator](programs.md) executes their arm64 or x86-64 instructions.
4. **The server opens a socket.** When nginx asks Linux to listen on port `80`, the emulator passes that system call to [Baba Yaga](kernel.md), Cauldron's Linux compatibility layer. It connects the socket to [Gossamer](network.md#gossamer), Cauldron's virtual network.

```mermaid
flowchart TD
    editor["VS Code editor"] -->|Docker API| engine["wci · container engine"]
    cli["Bundled docker command"] -->|Docker API| engine
    engine -->|Start container| runtime["Cauldron runtime"]
    runtime -->|Run Linux binary| cpu["CPU emulator"]
    cpu -->|System calls| kernel["Baba Yaga · Linux compatibility layer"]
    kernel -->|Files| disk["Browser storage"]
    kernel -->|Sockets| net["Gossamer · virtual network"]
```

At this point other containers on the same network can reach nginx. For a desktop app, the [bridge](network.md#cauldron-bridge) listens on the published port on your computer and forwards the request to nginx.

## Development environments and services

Cauldron groups an application's files, tools and services into an environment. For a Compose stack, the environment can run just the services described in the Compose file.

When you choose **Open in Editor**, Cauldron adds a development container alongside those services. The editor opens the environment's files there, and new terminals start there by default. Restarting a service leaves your development shell running.

## How the editor and shell share a file

Take an environment named `shop` with a Debian development container. Cauldron calls the container `shop-dev` and mounts the [environment volume](files.md) at `/workspaces/shop`.

Saving `message.txt` in the editor writes to that volume. When the environment shell runs `cat message.txt`, the emulator runs Debian's `cat` binary. Baba Yaga resolves the filename in `/workspaces/shop` and returns the bytes the editor saved. The terminal displays the result.

When you rebuild, Cauldron replaces `shop-dev` and mounts the existing volume in its replacement. You can change the tools in the image and keep the source files.

## Connecting Gitea to PostgreSQL

In the [Gitea Compose example](../../examples/gitea-postgres/compose.yaml), the engine puts the Git server and PostgreSQL on a shared network. It registers the database under its Compose service name, `db`.

When Gitea connects to `db:5432`, Gossamer resolves `db` on that network. The connection stays inside Cauldron. Only the web interface needs a published port for you to reach it from outside the environment.

Try the [Gitea example](../using/compose.md#run-gitea-with-postgresql) or see how [Preview](network.md#preview) reaches a published port.

---

Next · [Editor and terminals](workspace.md)
