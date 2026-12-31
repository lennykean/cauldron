# Images and containers

[Documentation](../README.md) / [How Cauldron works](README.md)

Cauldron's container engine is called wci (Wasm Container Interface). It runs in a browser worker and keeps track of the images, containers, volumes and networks in one Cauldron installation.

When you select **Run** in the editor, wci decides which image and settings to use. It asks the image store for the files and hands the container configuration to the [runtime](../machine.md#runtime-components). The runtime sets up the mounts and network and starts the first process.

## How the engine starts a development container

Consider an environment named `shop` that uses Debian for development. Cauldron names its development container `shop-dev`. Here's what wci and the runtime do when the editor opens that environment for the first time.

1. **Find the image.** The image store checks browser storage and pulls any missing layers. For a multi-platform image Cauldron prefers `linux/arm64` and falls back to `linux/amd64`. [Registry access](../installation/README.md#choose-an-installation) depends on how you run Cauldron.
2. **Create `shop-dev`.** The container gets a private writable layer over the cached image. Other environments can reuse the same cached layers.
3. **Mount the environment volume.** Cauldron mounts it at `/workspaces/shop`. This is the folder the editor opens and the initial working directory for environment terminals.
4. **Start the development container.** Its main process keeps it running between terminal sessions. A new environment terminal starts a shell inside the existing container.

```mermaid
---
title: Files visible in shop-dev
---
flowchart TD
    image["Debian image"] -->|Supplies cat| root["Container file system"]
    changes["Writable layer"] -->|Holds changes outside mounts| root
    volume["Environment volume"] -->|Mounted at /workspaces/shop| root
```

When you type `cat message.txt`, the program comes from the image and the file comes from the environment volume. The shell starts `cat` as a separate process. When it finishes, the shell and the container's main program keep running.

In the editor, **Configuration** shows the startup command and mounts. **Processes** lists the programs currently running.

## One engine, different views

The Containers sidebar and `docker ps` both ask the same engine what's running. They can show different lists because the engine knows where a request came from.

In the bundled terminal, `docker ps` lists running containers across environments. In `shop-dev`, the same command normally shows only containers in `shop`. Other programs you start in that shell get the same access.

Both clients use a [subset of the Docker Engine API](../docker-api.md). The editor sends messages directly to Cauldron's container engine. The command line uses a socket, a communication channel inside the container at `/var/run/docker.sock`.

## Containers in a Compose project

A Compose file lets you describe several services together. In the [Gitea example](../using/compose.md#run-gitea-with-postgresql), the engine creates one container for the Git server and another for PostgreSQL. Each has its own writable layer. They share a [network](network.md#gossamer) so the Git server can query the database.

---

Inspect a container in the [Containers sidebar](../using/containers.md#inspect-or-change-a-container) or from the [command line](../automation/cli.md). Continue with [Running Linux programs in the browser](programs.md) to see how the emulator runs a binary from an image.

[Container creation options](../docker-api.md#creating-a-container) · [wci implementation](../../core/README.md)
