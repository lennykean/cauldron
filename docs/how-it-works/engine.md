# Images and containers

[How Cauldron works](README.md)

Open **Containers** in the editor or run `docker ps` in a Cauldron terminal. Both ask the same container engine, **wci** (Wasm Container Interface), what is running. The engine keeps track of the images you have, the containers created from them and the volumes and networks each container uses.

An image supplies a container's initial files, including programs and their libraries. wci uses the image's defaults and any overrides you supply to choose the first program and its arguments. The runtime sets up the container's files and network. [Baba Yaga](kernel.md), Cauldron's kernel, finds the program inside the container. The CPU emulator can then run any supported Linux binary in the image, such as a shell, a database server or a language interpreter.

## One engine, different views

The editor sends requests to wci over a browser message channel. The bundled `docker` command sends them through a socket at `/var/run/docker.sock` inside its container. Both use a subset of Docker's Engine API.

For a request through the socket, wci knows which container sent it. In the [bundled terminal](workspace.md#terminal-locations), `docker ps` lists running containers across projects. In the terminal for the `shop` project, the same command lists `shop-dev` and any other running containers in `shop` by default. Programs in that terminal have the same access as the shell.

## Starting shop-dev

For example, when you [create `shop` from the **Node.js** template](../using/environments.md#creating-a-nodejs-project), the editor asks wci to set up a development environment. The image `node:lts-slim` provides Node.js, its libraries and a shell.

1. **Choose the image.** If the image is missing, wci asks the image store to pull it from a registry. For Docker Hub, use the [Chrome extension or full local build](../installation/README.md). When an image supports several processors, Cauldron looks for `linux/arm64` first, then `linux/amd64` (x86-64). An image consists of layers of files. The store reuses layers it already has.
2. **Create the container.** wci gives `shop-dev` its own writable layer over the read-only image. Another project can use the same image without seeing changes made in this layer.
3. **Mount the project.** A mount makes a separate set of files appear at a path inside the container. Under `/workspaces/shop`, the shell and the editor see the same [project volume](files.md). A script saved there, such as [`sum.js`](../using/editor.md#running-a-file), survives a rebuild of `shop-dev`.
4. **Start the first process.** Once the mounts and network are ready, the runtime asks Baba Yaga to start the container's main program. In this template the program waits, keeping the development container running between terminal sessions.

When you run `node sum.js`, the executable comes from the image and the script comes from the volume.

```mermaid
---
title: Files visible in shop-dev
---
flowchart TD
    image["Read-only Node.js image"] -->|Supplies Node.js| root["Container file system"]
    changes["Writable layer"] -->|Holds changes outside mounts| root
    volume["Project volume"] -->|Mounted at /workspaces/shop| root
```

Open **Configuration** on `shop-dev` to see the command and mounts. **Processes** shows the main program and any shells you have open. The shell starts Node as another process in `shop-dev`. When Node exits, the prompt returns and the container keeps running.

## Containers in a Compose project

In the [Gitea and PostgreSQL example](../using/compose.md#run-gitea-with-postgresql), wci reads the Compose file and creates a separate container for each service. Each has its own main program and writable layer. Both join the same network, where [Gossamer](network.md#gossamer) lets Gitea reach PostgreSQL at `db:5432`.

[Inspect a container](../using/containers.md#inspect-or-change-a-container) or [use the command line](../automation/cli.md). Continue with [Running Linux programs in Chrome](programs.md) to see how the emulator runs a binary from an image.

[Container creation options](../docker-api.md#creating-a-container) · [wci implementation](../../core/README.md)
