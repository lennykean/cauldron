# How Cauldron works

[Documentation](../README.md)

Cauldron runs Linux containers from unmodified Docker images inside Chrome. When you open a terminal or start a database, the [VS Code workbench](workspace.md) sends your request to Cauldron's [container engine](engine.md), **wci**, in the same browser.

An **image** supplies a program, its libraries and other files. The engine creates a **container** from that image and starts programs inside it. Each container has its own view of files, processes and network connections.

## Running a Linux program

The shell in the `cauldron/terminal` image and the PostgreSQL server in `postgres:alpine` are both Linux executables. A web page can't run the processor instructions in either executable directly.

Cauldron's [CPU emulator](programs.md) interprets these instructions one at a time, regardless of the programming language. It also translates frequently used arm64 code into WebAssembly (Wasm), which Chrome runs directly. For x86-64 programs it uses the interpreter throughout.

When the shell reads a command or PostgreSQL accepts a connection, the program asks the operating system for help through a **system call**. Chrome doesn't provide Linux system calls to web pages. The emulator passes requests like these to [Baba Yaga](kernel.md), Cauldron's kernel. One kernel serves all the containers in the engine.

```mermaid
---
title: Running a Linux program in Chrome
---
flowchart TB
    engine["Container engine"] -->|Starts| program["Linux program in a container"]
    program -->|Processor instructions| cpu["CPU emulator"]
    cpu -->|System calls| kernel["Baba Yaga kernel"]
    kernel -->|Input and output| terminal["Terminal"]
    kernel -->|File access| files[("Mounted files")]
    kernel -->|Connections| network["Virtual network"]
```

A program can fail if it needs an instruction or a Linux system call that Cauldron doesn't support.

## Development environments and services

A **development environment** pairs a container for your tools with a **volume** for your project files. The engine **mounts** the volume, making its files available in a folder inside the container. Cauldron keeps the volume in [browser storage](files.md), separate from the container. You can replace the tools and keep your code.

A **Compose project** groups services with their networks and volumes. Services can run on their own or alongside a development container. You can restart a database while your development shell stays open.

To try the `shop` and Gitea examples, use a [full local build](../installation/README.md#from-a-source-checkout) or [open the editor from the Chrome extension](../installation/extension.md#open-the-editor). Both can pull missing images from Docker Hub. The static site lacks the proxies for these downloads and for fetching the Gitea project from GitHub.

## Running `node sum.js`

Suppose you create `shop` from the **Node.js** template. It starts with one development container, `shop-dev`, and an empty project folder. The editor and shell share the project volume mounted at `/workspaces/shop`.

Saving the script [`sum.js`](../using/editor.md#running-a-file) in the editor writes it to that volume. When you type `node sum.js` in the terminal, the shell starts the `node` executable from the `node:lts-slim` image.

Baba Yaga handles Node's requests to open and read `sum.js` from the volume. Node runs the JavaScript to add 1, 2 and 3, then writes the result. The kernel passes the output back to the terminal, where `The sum is 6` appears above the next shell prompt.

## Connecting Gitea to PostgreSQL

The [pinned copy of the Gitea Compose file](../../examples/gitea-postgres/compose.yaml) describes a separate project with two services, the Git server `gitea` and the PostgreSQL database `db`.

With `shop` open, select **Show All Containers** in the **Containers** sidebar. Above the list, choose **More** > **Examples**. Selecting **Review** beside Gitea fetches the current file from Docker Awesome Compose on GitHub. Check the images, ports and **Access**. If **Earlier data** appears, choose **Start empty** to keep the old volumes separate. Note the new project name before selecting **Run**.

The two services appear under that name. **Show All Containers** leaves your shell in `shop-dev`, where the engine limits `docker ps` to containers in `shop` by default.

To see both projects, use the arrow beside **+** in the terminal panel and choose **Cauldron**. In this [bundled terminal](workspace.md#terminal-locations), `docker ps` shows full container names. With the default project name `gitea-postgres`, the `db` container is `gitea-postgres-db-1`.

A full local build can route Preview requests inside Chrome. In the Chrome extension and on the static site, [`cauldron-bridge`](../installation/bridge.md) must open the published port on your computer first. Once Gitea is listening, select the linked port on the `gitea` row, normally `3000`, to open the setup page in **Preview**.

The PostgreSQL host in setup is `db:5432`. Compose uses the service name `db` as a network alias for the database container. [Gossamer](network.md#gossamer), Cauldron's virtual network, resolves that name within the project. Gitea can reach PostgreSQL without publishing port `5432` or using the bridge.

[Create the Node.js project](../using/environments.md#creating-a-nodejs-project) or [run Gitea with PostgreSQL](../using/compose.md#run-gitea-with-postgresql).

---

Next · [Editor and terminals](workspace.md)
