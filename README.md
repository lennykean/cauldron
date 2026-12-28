<p align="center">
  <img src="editor/web/icon.svg" alt="Cauldron logo" width="128" height="128" />
</p>

<h1 id="cauldron" align="center">Cauldron</h1>

Cauldron runs Linux containers and Docker Compose stacks directly in Chrome. WebAssembly (Wasm), Cauldron's [custom kernel](docs/how-it-works/kernel.md) and a virtual network stack run unmodified Docker images locally in the browser.

The VS Code–based editor and terminal use the tools in your development container, so you don’t need to install them on your computer.

The optional [Chrome extension](docs/installation/extension.md) keeps its containers running after you close the Cauldron tab, as long as Chrome stays open. The extension and the site [store their data separately](docs/using/saving.md).

[**How Cauldron works**](docs/how-it-works/README.md) follows a Linux command from the terminal to the kernel and back. The [**Quick start**](docs/quick-start.md) uses the bundled terminal to save a file and reopen it in the editor.

## Networking

[Gossamer](docs/how-it-works/network.md#gossamer) provides a virtual network inside Cauldron. Compose services on the same network can reach each other by name, such as `db:5432`.

The [full local server](server/README.md#cauldron-bridge-connection) normally starts the optional native [`cauldron-bridge`](docs/installation/bridge.md). For published ports on the static site or in the Chrome extension, run the bridge separately on your computer.

A connected bridge automatically binds published ports on `localhost` when available. With [`8080:80`](docs/using/networking.md#publish-a-port), host applications reach port `80` in the container at `localhost:8080`.

The bridge carries raw IPv4 packets (layer 3) between Gossamer and the host over a WebSocket (layer 7). It uses TCP and UDP sockets on the host to connect containers to permitted external services.

With the bridge off, [Scry](docs/how-it-works/network.md#scry) can make web requests through the browser for tools such as npm and pip. On a web page, the destination site must allow the browser to read its response.

<a id="try-it"></a>

## Quick start

To run Cauldron locally, clone this repository and [set up the build tools](docs/development/README.md#build-requirements). Run `tools/try.sh` from the repository root. It [builds Cauldron](#build-from-source), starts a local server and opens the editor in your default browser. If the editor doesn’t open in Chrome or Brave, paste the printed address into a regular window in either browser.

If someone hosts Cauldron for you, ask them for the site address. If they supplied `cauldron-pages.tar.gz`, follow the [Pages archive instructions](docs/installation/README.md#from-a-pages-archive).

On the first visit, the **Containers** tab shows **Get started**. Select **Open Terminal**. In an existing workspace, [start a new Cauldron shell](docs/quick-start.md#open-a-terminal). Run `docker ps` to list running containers, including the bundled terminal with `cauldron/terminal` under `IMAGE`.

### Projects and services

The bundled terminal works on the static site, which omits the registry and Git proxies. The examples below need Docker Hub for missing images, including `node:lts-slim` for the Node.js project. [Install the Chrome extension](docs/installation/extension.md) and [open its editor](docs/installation/extension.md#open-the-editor), or use a [full local build](docs/installation/README.md#from-a-source-checkout).

Return to the original site address and browser profile for existing files. Before [moving projects to another installation](docs/using/saving.md#moving-work-between-installations), keep the originals and copy important files in Cauldron Home separately.

From a project, select **Show All Containers** in the **Containers** sidebar.

| Example | On **Get started** | Above an existing list |
| --- | --- | --- |
| [Create `shop`](docs/using/environments.md#creating-a-nodejs-project) | **Node.js** under **Development** | **Create Environment** > **Node.js** |
| [Run nginx](docs/using/containers.md#pull-and-run-an-image) | **Run Container from Image** under **Containers** | **Run…** |
| [Run Gitea with PostgreSQL](docs/using/compose.md#run-gitea-with-postgresql) | **Examples** under **Containers** | **More** > **Examples** |

For the [Docker Awesome Compose](https://github.com/docker/awesome-compose/blob/master/gitea-postgres/compose.yaml) example, select **Review** beside Gitea. Check the images, ports and **Access**. If **Earlier data** appears, choose **Start empty** to keep the old volumes separate. Then select **Run**.

Once nginx or Gitea is listening, select its linked port to [open Preview](docs/using/networking.md#open-preview). A fresh Gitea installation shows its setup form. In the extension, Preview needs a [connected bridge](docs/installation/bridge.md).

In `shop`, the editor and terminal share the project folder in `shop-dev`. After you [save `sum.js`](docs/using/editor.md#running-a-file), `node sum.js` prints `The sum is 6`.

![The shop project with sum.js open in the editor and The sum is 6 in the shop-dev terminal.](docs/screenshots/shop.png)

<a id="parts"></a>
<a id="names"></a>

## Container runtime

Cauldron's [CPU emulator](docs/how-it-works/programs.md) executes the arm64 or x86-64 instructions in a Linux binary from the container image. A shell, the Python interpreter, PostgreSQL and Node.js all run this way. The emulator interprets both instruction sets and translates frequently used arm64 code to Wasm.

Linux programs make system calls to read files, write to terminals and open network connections. The emulator passes these calls to [Baba Yaga](docs/how-it-works/kernel.md), the kernel shared by all containers. Wasm programs such as `cauldron` make POSIX calls to the same kernel through [wosix](docs/how-it-works/kernel.md#wosix) (Wasm Operating System Interface).

[wci](docs/how-it-works/engine.md) (Wasm Container Interface) manages images, containers, volumes, networks and Compose projects. For `shop`, it starts `shop-dev` from the Node.js image and mounts the [project volume](docs/how-it-works/files.md) at `/workspaces/shop`.

The editor and the [`cauldron` command](docs/automation/cli.md) reach wci through a subset of the [Docker Engine API](docs/docker-api.md). In the bundled terminal, `docker` and `cauldron` run the same client, but only `cauldron` supports `open`. After creating `shop`, run `cauldron open shop` to [open an interactive shell in that project](docs/automation/cli.md#run-a-command-in-a-project).

## Build from source

The [build instructions](docs/development/README.md) cover Node.js 25 or later, Docker and the other tools for macOS and Linux. After the first build, you can [start the local server](docs/installation/README.md#from-a-source-checkout) without rebuilding.

<a id="documents"></a>

## Documentation

[Documentation index](docs/README.md) · [Using Cauldron](docs/using/README.md) · [Automation](docs/automation/README.md) · [Troubleshooting](docs/troubleshooting.md) · [Technical reference](docs/reference/README.md)
