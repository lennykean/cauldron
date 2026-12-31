# Gossamer and external access

[Documentation](../README.md) / [How Cauldron works](README.md)

Cauldron provides private networks for your containers. When a container needs to connect to an outside server, for example over SSH, [cauldron-bridge](#cauldron-bridge) opens the connection on your computer. It also lets desktop apps reach containers.

Two containers on a shared network can talk directly. Tools such as npm can download packages through Cauldron's [web proxy](#scry) without the bridge.

## Gossamer

Gossamer is Cauldron's virtual network stack. The [container engine](engine.md) sets up the networks and registers service names. When a Linux program opens a socket, Cauldron's [Linux compatibility layer](kernel.md) uses Gossamer to route its traffic.

Take the [Gitea and PostgreSQL example](../using/compose.md#run-gitea-with-postgresql). Both services join the same Compose network. Gitea connects to `db:5432`, where `db` is PostgreSQL's service name. Gossamer resolves that name on the shared network, and the data travels between the containers in memory. Neither service needs a published port for this connection.

The editor's **Live Network** view shows the containers and traffic between them. If containers in different environments both appear on the default network named `bridge`, Cauldron still keeps their names and addresses separate through [network isolation](../networking.md#network-isolation-between-environments).

## Preview

Preview is the editor's built-in view of a web app. Suppose nginx publishes `8080:80`. Selecting `8080` in the editor opens the page served by nginx on port `80`.

Preview shows `localhost:8080` in the address field. How it gets the page depends on your installation.

- **Full local build.** Preview loads the page at a separate address, by default `http://8080.cauldron.localhost:2739/`. Each port gets its own browser storage. A service worker sends the request straight to nginx through Gossamer. This works without the bridge, even if another program on your computer is using port `8080`.
- **Browser extension or static site.** Preview uses `http://localhost:8080/` on your computer. The bridge must be connected and listening on that port. This also applies to a static Pages archive served locally.

To open the same page in a new tab, use [Preview's browser button](../using/networking.md#how-preview-connects). Copying `localhost:8080` into a desktop app connects to whichever program owns that port on your computer.

## cauldron-bridge

Suppose you run `ssh` inside a container. Cauldron passes the connection request to the bridge on your computer. The bridge connects to the SSH server and passes the data back and forth. The SSH client in the container still handles authentication and encryption.

For an incoming connection, publishing `8080:80` tells Cauldron to ask the bridge to listen on `localhost:8080`. When your desktop app connects, the bridge sends its request to Cauldron. Gossamer delivers it to nginx on port `80` and returns the reply.

```mermaid
---
title: Container, Preview and desktop connections
---
flowchart TB
    subgraph browser["Chromium browser"]
        git["Gitea"] -->|"Gossamer to db:5432"| db["PostgreSQL"]
        preview["Preview in a full local build"] -->|"Service worker"| network["Gossamer"]
        network -->|"Port 80"| nginx["nginx"]
    end
    app["Desktop app"] -->|"localhost:8080"| bridge["Native cauldron-bridge"]
    bridge <-->|"Request and reply"| network
```

The full local server normally starts its own bridge. With the extension or a static site, install and start the [bridge](../installation/bridge.md) on the computer running the browser. It serves all containers in the connected engine. Programs on that computer can use the open ports. Other computers on the network cannot use them.

On the hosted site, the image store can use the bridge to reach Docker Hub and other HTTPS registries. Cauldron's bridge client verifies the registry certificate and handles TLS. The bridge supplies the network connection. The extension can contact registries directly, and a full local build can use its server's registry proxy.

The bridge blocks outgoing connections to your computer and private networks by default. To allow a specific destination, change the [bridge startup options](../using/networking.md#reach-the-internet-or-a-private-address). The [bridge protocol](../../bridge/README.md#link-format-version-1) describes how Cauldron carries traffic between the container engine and the bridge.

## Scry

For outgoing HTTP requests, Cauldron has another option. Scry is a proxy that uses the browser's own ability to fetch web pages. When the bridge is off, Cauldron configures supported tools such as npm to use Scry.

For example, during `npm install`, Scry asks the browser to fetch each package over HTTPS and passes the response back to npm. An ordinary web page can only read responses from sites that allow it. The browser extension can reach more sites.

Scry needs a web request it can read. It cannot carry an SSH session or a program's already encrypted connection. A package download can therefore work while an application trying to reach the same site directly needs the bridge.

---

For the rules on service names, port forwarding and access between environments, see the [networking reference](../networking.md).

To try this in the editor, open [Preview](../using/networking.md#open-preview) for a web app or run [Gitea with PostgreSQL](../using/compose.md#run-gitea-with-postgresql).
