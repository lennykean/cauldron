# Gossamer and external access

[How Cauldron works](README.md)

In the [Gitea and PostgreSQL example](../using/compose.md#run-gitea-with-postgresql), **Containers** shows a link for Gitea, usually on port `3000`. PostgreSQL has no published port. Gitea can still use the database because both services run on the same network inside Chrome.

## Gossamer

Gossamer is Cauldron's virtual network. The [container engine](engine.md) creates a network for the Compose project and registers its service names. In Gitea's setup form, the PostgreSQL host is `db:5432`. Gossamer looks up `db` on the shared network and connects Gitea to the port where PostgreSQL listens. [Baba Yaga](kernel.md), the kernel both containers use, passes data between the two programs in memory.

Inside Gitea, `localhost` would point to Gitea's own container. The database container can use Gitea's name, too. On a fresh installation, requesting `http://gitea:3000/` from there returns Gitea's setup page. In **Live Network**, you can see the containers and inspect traffic between them. Neither connection needs a program running outside Chrome.

## Preview

A published port gives a service a number outside its container. In a separate [nginx example](../using/networking.md#publish-a-port), `8080:80` maps outside port `8080` to port `80` inside nginx. Select `8080` under **Ports** to open the welcome page in Preview.

Where the request goes depends on how you opened Cauldron.

- **Full local build** — The page server gives each port a separate browser address so that apps have their own local storage. At the default server port, nginx opens at `http://8080.cauldron.localhost:2739/`. A service worker in Chrome sends the request straight to the running container through Gossamer. This works without the bridge, even if another program on your computer is using port `8080`.
- **Chrome extension or static site** — Preview uses `http://localhost:8080/` on your computer. It needs the bridge to open that port for nginx. This also applies to a static Pages archive served locally.

## cauldron-bridge

To reach nginx from a desktop app, use `localhost:8080` on the computer running Chrome. A browser page cannot listen for those connections on your computer. The optional native program **cauldron-bridge** automatically binds available published ports when it connects and as containers start. To pass the request to nginx and return its reply, the bridge carries IPv4 packets in both directions over a WebSocket to Gossamer.

```mermaid
---
title: Container, Preview and desktop connections
---
flowchart TB
    subgraph browser["Chrome"]
        git["Gitea"] -->|"Gossamer to db:5432"| db["PostgreSQL"]
        preview["Preview in a full local build"] -->|"Service worker"| network["Gossamer"]
        network -->|"Port 80"| nginx["nginx"]
    end
    app["Desktop app"] -->|"localhost:8080"| bridge["Native cauldron-bridge"]
    bridge <-->|"IPv4 over WebSocket"| network
```

The full local server normally starts its own bridge. With the extension or a static site, [install and start the bridge](../installation/bridge.md) on the computer running Chrome. It serves all containers in the connected engine. Programs on that computer can use the open ports. Other computers on the network cannot use them.

The bridge also handles outgoing connections, including SSH and HTTPS when the program itself encrypts the traffic. It blocks destinations on your computer and private networks by default. To allow a specific destination, [change the bridge startup options](../using/networking.md#reach-the-internet-or-a-private-address).

## Scry

With the bridge off, `npm install` can still download packages. Cauldron points npm at **Scry**, its web proxy inside Chrome. Scry asks the browser to fetch the package over HTTPS and passes the response back to npm. An ordinary web page can only read responses from sites that allow it. The Chrome extension can reach more sites.

Scry needs a web request it can read. It cannot carry an SSH session or a program's already encrypted connection. A package download can therefore work while an application trying to reach the same site directly needs the bridge.

For the rules on service names, port forwarding and access between projects, see the [networking reference](../networking.md#gossamer).

[Open Preview](../using/networking.md#open-preview) or [run Gitea with PostgreSQL](../using/compose.md#run-gitea-with-postgresql).
