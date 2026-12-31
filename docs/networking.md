# Container networking

[Documentation](README.md) / [Technical reference](reference/README.md)

Containers can reach each other on a private network inside Cauldron. To connect to an outside server over SSH or reach a container from a desktop app, use [cauldron-bridge](#cauldron-bridge). It runs on your computer and makes those connections for Cauldron. Supported tools can also download packages through Cauldron's [web proxy](#scry).

| What you want to do | How Cauldron makes the connection |
| --- | --- |
| Connect a web app to its database on the same network | [Gossamer](#gossamer), Cauldron's virtual network, connects services by name. |
| Download a package from inside a container | Supported tools can ask the browser to fetch it through [Scry](#scry), Cauldron's web proxy. |
| Use SSH or connect to an external database | The [bridge](#cauldron-bridge) opens a connection to the server on the container's behalf. |
| Open the app from your computer | The bridge listens on a [published or forwarded port](#ports) on `localhost`. |
| Open the app in the editor | [Preview](#app-previews) uses the bridge on the hosted site and in the browser extension. A full local build can reach the app directly inside Cauldron. |

In the [networking example](using/networking.md#send-a-request-between-two-containers), you'll send an HTTP request from one container to another. The [architecture guide](how-it-works/network.md) follows a request from a web app to its database.

## Gossamer

Gossamer is Cauldron's virtual network. In the [Gitea example](using/compose.md#run-gitea-with-postgresql), the Git server connects to PostgreSQL at `db:5432`. Here's how that works.

1. Cauldron's [container engine](how-it-works/engine.md), wci, creates a network for the Compose project. It assigns each service an address and registers its name and aliases. PostgreSQL's service name is `db`.
2. Gitea looks up the [service name](#name-resolution) `db` and asks to connect to port `5432` at that address.
3. Cauldron's [Linux compatibility layer](how-it-works/kernel.md), Baba Yaga, handles Gitea's `connect` and `send` calls. It passes data between the two sockets through shared memory.

This traffic stays inside Cauldron. A packet capture on your computer with `tcpdump` won't show it. Use [Live Network](using/networking.md#connect-services-and-inspect-traffic) in the editor to see the connection.

Each Compose project gets its own network by default. You can also create one with `cauldron network create`. Normally each container has its own `localhost` and ports. With `network_mode: service:db` or `--network container:NAME`, both containers share the same network stack, including `localhost`. Their [access permissions](logins.md#environment-access-boundaries) stay separate. See the [kernel network interface](machine.md#gossamer-virtual-network) for implementation details.

### Connection routing

The kernel handles connections to the container itself and to other containers on its networks. It hands other destinations to Cauldron's [gateway](../machine/src/outside.ts), which chooses how to reach them. For TCP, the first matching row wins.

| Destination | Route |
| --- | --- |
| Container address on a shared network | Directly to its listening socket |
| A server covered by [Git sign-in](logins.md#git-over-https) | The Git gateway handles configured requests and forwards them over HTTPS |
| `scry` on port `80` | [Scry](#scry), even when the bridge is connected |
| A published or explicitly forwarded port at the host address | The container that owns the port, subject to [environment permissions](#network-isolation-between-environments) |
| Another external address with a connected bridge | The bridge, subject to its [destination rules](../bridge/README.md#connection-and-destination-rules) |
| Public HTTP on port `80` without a bridge | Scry |
| Other external traffic without a bridge | The connection fails with `ENETUNREACH`. Cauldron reports the destination. |

Tests and command-line clients running outside the browser in Node.js can use the [computer's sockets](../machine/src/way-out-node.ts) directly. They still check private addresses. See the [gateway tests](../machine/test/outside.test.ts) for examples of each route.

### Network isolation between environments

An environment groups an app's files, tools and services. It determines which other containers your app is allowed to reach. A network determines which services it can find by name.

In the [Gitea example](using/compose.md#run-gitea-with-postgresql), Compose puts Gitea and PostgreSQL on the same network, so Gitea can use `db:5432`. A plain `docker run` in the environment's terminal joins the default network instead. To use `db` from that container, join it to the Compose network.

Two environments can both have a service called `db`. On the default network named `bridge`, the engine assigns unique addresses but keeps names, address visibility and broadcasts separate for each environment. Standalone containers share a separate part of that network. The network called `bridge` exists even if you've never installed the program `cauldron-bridge`.

Publishing a port gives the service another address. Who can use that address from inside Cauldron?

- A container in the same environment can use the port, even from another network.
- A container in another environment gets a refusal by default. This applies to `host.docker.internal`, the gateway address, loopback aliases, `localhost` forwarding and automatic forwards. The bridge option `--allow 127.0.0.1` leaves these checks in place.
- A standalone container outside any environment can reach published ports across environments.

Before granting access, check what else the permission covers. Under **Access** > **Other environments**, granting access to another environment also covers its files, secrets, logins and containers. **Everything in Cauldron** covers all containers, volumes and files. It includes ports published by standalone containers, such as a database started from the bundled terminal with `5432:5432`.

With **Asks first**, the program waits for a decision and can time out. Revoking access leaves existing connections open. The environments still need a shared network for direct connections by container address.

The [runtime](../machine/src/network.ts) checks a published port with `POST /cauldron/v1/access/port`. It caches approval for that pair of containers for one second. See the [permission checks](../core/crates/wci-core/src/access.rs) and [isolation tests](../core/crates/wci-core/tests/projects.rs).

### Name resolution

Cauldron's [name server](../machine/src/dns.ts) listens at `127.0.0.11`. It checks service names and aliases on the container's own networks first. It also knows the special names `scry` and `host.docker.internal`. If all of a container's networks are internal, it sends no DNS queries outside and gets no external answers.

For an external name, such as `registry.npmjs.org`, the result depends on how Cauldron can reach the internet.

- **Bridge connected.** The gateway can ask the bridge to look up the name. The bridge returns IPv4 addresses.
- **Bridge off.** A browser can fetch a URL without revealing the server's IP address to the page. For eligible names, Gossamer gives the program a [temporary address](../machine/src/placeholders.ts) from `198.18.0.0/15`. When the program connects, the gateway uses that address to recover the original name. It can then pass the name to Scry or tell you which site it couldn't reach.

Each container can introduce up to 16,384 names. Cauldron saves the mapping so a program that cached a temporary address can still use it after the bridge connects.

**Reaching the computer.** `host.docker.internal`, `gateway.docker.internal` and the Compose value `host-gateway` refer to `192.168.65.254`. A container's network gateway also represents your computer. If the port belongs to another container, Cauldron routes [permitted connections](#network-isolation-between-environments) internally. A service running on the computer's own loopback interface needs a bridge started with `--allow 127.0.0.1`. Read the [scope of this permission](using/networking.md#reach-the-internet-or-a-private-address) first.

## Scry

[Scry](../scry/README.md) lets a program in a container ask the browser to make a web request for it. That's how `npm install` can download a package when the bridge is off.

Suppose npm needs the package list from `https://registry.npmjs.org/`. Cauldron gives npm the address `http://scry/https/registry.npmjs.org/`. There are two requests.

1. npm sends an HTTP request to Cauldron's web proxy at `scry`. This request stays inside Cauldron.
2. Scry reads the destination from the path. The browser connects to `https://registry.npmjs.org/`, checks the certificate and returns the result. Scry rewrites the package download links so npm can use the same route.

The explicit `scry` address still works when the bridge is on. A plain request to `http://registry.npmjs.org/` would have a different meaning. With the bridge on, that request could leave your computer unencrypted.

### HTTPS client configuration

A program that handles HTTPS itself encrypts the request before Scry can read it. Such a program needs a direct connection through the [bridge](#cauldron-bridge). For supported tools, Cauldron supplies [settings](../machine/src/tool-settings.ts) at startup that let the browser handle HTTPS. Settings in the image or supplied by the user take precedence.

| Tool | Handling |
| --- | --- |
| Cauldron's curl and Git in `/opt/cauldron` | A placeholder address selects Scry. For a real external address, the client encrypts the connection itself. Both preserve the site's original HTTPS URL for passwords and cookies. See [curl proxy support](../cli/tools/curl/README.md). |
| Cauldron's wget | Cauldron's [BusyBox patch](../kernel/busybox/patches/0005-wget-through-scry.patch) routes HTTPS requests through Scry with or without the bridge. |
| Git with a [Cauldron login](logins.md#git-over-https) | In eligible containers a Git setting rewrites a URL such as `https://github.com/` to `http://github.com/`. Cauldron's Git gateway intercepts that request and forwards it over HTTPS. The full local server supplies the Git proxy. |
| Git supplied by the image | In the browser extension with the bridge off, the runtime adds the Git URL rewrite below. |
| npm, pip and uv | With the bridge off, their package indexes point to Scry. It rewrites download links in npm and PyPI indexes. On a web page the default also disables npm's audit request because the registry refuses it. |
| Go | With the bridge off, `GOPROXY` and `GOSUMDB` use Scry. |
| apt | HTTP repositories on port `80` need no client setting. The site must still accept the request. |

For reference, these are the Git settings that the browser extension supplies with the bridge off. It leaves them out if the image already sets `GIT_CONFIG_COUNT`.

```sh
GIT_CONFIG_COUNT=1
GIT_CONFIG_KEY_0=url.http://scry/https/.insteadOf
GIT_CONFIG_VALUE_0=https://
```

### Request privacy and access rules

Scry omits the browser's cookies and stored logins. Credentials supplied by the program can still accompany a request. Scry reports the destination and reason for a refusal without logging request contents.

Scry rejects private addresses by default. For hostnames, it asks Chrome to restrict the request to public destinations. Chrome may establish a connection before checking the address. See [limits of browser address checks](../scry/README.md#limits-of-browser-address-checks).

### Scry limitations

- Scry has no general WebSocket transport. [Preview](../preview/README.md#request-routing-to-containers) handles app WebSockets separately.
- The extension can recover headers and redirect details hidden by `fetch`. A web page relies on the browser to follow redirects and cannot read `Set-Cookie`.
- Scry buffers an upload until complete, up to 256 MiB by default.
- Plain `http://` stays HTTP. A secure page can block mixed-content requests.
- On a web page, each site must allow cross-origin reads. A reachable site that refuses the request produces `502` with `X-Scry-Error: site-refuses` and an event identifying the site.

The following results apply to the [Scry site checks](../scry/README.md#web-page-restrictions). Registry policies can change. Git access through the local page server uses its own proxy.

| Worked through Scry on a web page | Needed an extension or direct connection |
|---|---|
| npm, pip, uv, `go get` | Git with GitHub, apt, apk, cargo, gem, Composer, Maven |

## cauldron-bridge

[cauldron-bridge](installation/bridge.md) is a program you run on the same computer as your browser. It lets containers connect to external servers and desktop apps connect to containers. You can install and run it without administrator rights. A full local build normally starts it for you.

**From your computer to a container.** Suppose nginx is running in Cauldron with `8080:80` published. When you open `http://localhost:8080/` on your computer, the bridge accepts the connection on port `8080`. Cauldron delivers the request to nginx on port `80` and sends the reply back the same way. Your computer owns the listening port. The container keeps its address on Cauldron's private network.

**From a container to an external server.** Suppose a program in the container opens an SSH session. Cauldron asks the bridge to look up the server and connect to it from your computer. The bridge passes data in both directions. The program in the container still speaks SSH. For a direct HTTPS connection, that program also handles encryption and certificate checks.

Image downloads follow a separate path. On the hosted site, Cauldron can use the bridge to contact an HTTPS registry. Cauldron's image downloader handles encryption and checks the registry certificate in the browser. The extension can reach registries directly, and the [full local build](#local-page-server) has a registry proxy.

### When do you need the bridge?

| Task | Without the bridge | With the bridge |
| --- | --- | --- |
| Connect containers on the same network | [Gossamer](#gossamer) connects them | Same route |
| Use curl, Git, apt, npm or pip | [Scry](#scry) can handle supported web requests, subject to [tool settings](#https-client-configuration) and browser restrictions | Tools can connect directly to permitted destinations. Some still use Scry. |
| Use SSH, ping, an external database or a program's own HTTPS connection | Scry can't carry these connections | The bridge supports IPv4 destinations allowed by its [connection rules](../bridge/README.md#connection-and-destination-rules). |
| Use a desktop client to reach a container | Publishing a port alone doesn't open it on your computer | The bridge opens available published and forwarded ports on your computer. |

### Connecting the bridge

Cauldron needs to know which bridge to use, and the bridge needs to know which site or extension you authorized. The [setup guide](installation/bridge.md#start-and-verify-the-connection) shows how to copy a command that includes both the editor's origin and a private token. You can also enter a token printed by a bridge you started yourself. A public page may prompt for local network access. The extension doesn't need that prompt. The [local page server](#local-page-server) manages its own token.

Once connected, open the **cauldron-bridge** tab to see which ports opened and which destinations Cauldron refused. The bridge blocks private addresses by default. Check the [destination rules](../bridge/README.md#connection-and-destination-rules) before granting access.

The [status bar](../extension/container-tools/src/bridge.ts), [bridge tab](../desktop/src/views/bridge/bridge-view.tsx) and `cauldron bridge-on` use the same [engine connection state](docker-api.md#bridge-status-and-port-forwarding). The engine can remember the connection across restarts. The bridge program still has to be running.

### Reconnecting and retrying ports

If the bridge stops, connections through it break and the ports it opened on your computer close. The containers can keep running. When Cauldron reconnects, it asks the bridge to reopen the ports. A TCP mapping stays inactive until the bridge confirms it.

If one port is busy, Cauldron retries it separately. TCP and UDP can use the same port number, so a UDP conflict won't prevent a TCP preview. See the [connection tests](../machine/test/way-out-bridge.test.ts).

### Inside the bridge connection

Cauldron's [bridge client](../bridge/README.md#browser-client) and the [Rust program on your computer](../bridge/README.md#bridge-server-implementation) share one WebSocket. They use it to agree on which ports to open and to carry traffic for all the containers. For each external connection, the Rust program opens a TCP or UDP socket on your computer. It also handles name lookups and ping.

If you're implementing a client, see the [bridge protocol](../bridge/README.md#link-format-version-1) for the IPv4 packet format, the network library used at each end and the [error codes](../bridge/README.md#connection-and-dns-errors). A blocked packet returns ICMP type 3, code 13.

The built-in WebSocket listener accepts only local connections and uses no transport encryption. [Custom bridge settings](../desktop/src/views/settings/bridge-section.tsx) accept local `ws://` or secure `wss://` addresses. A remote endpoint requires a separate encrypted connection. Published ports open on the computer running the bridge.

## Ports

In `8080:80`, nginx listens on port `80` inside the container. Cauldron reserves `8080` as the number other clients can use to reach it. A reservation alone doesn't tell you whether nginx is ready or whether the bridge could open `8080` on your computer.

[OpenPorts](../machine/src/open-ports.ts) tracks each mapping. The [network API](docker-api.md#bridge-status-and-port-forwarding) reports where a TCP mapping came from and whether it opened on this computer.

| Source | Lifetime and behavior |
| --- | --- |
| Published (`settings`) | A mapping such as `-p 8080:80` applies while the container runs. It can exist before nginx is listening. The runtime automatically asks a connected bridge to bind `127.0.0.1:8080` even for `-p 0.0.0.0:8080:80`. Only local clients can use it. See the [macOS exception for low ports](../bridge/README.md#connection-and-destination-rules). |
| Automatic (`program`) | With `"OpenPorts": true` in `HostConfig`, the runtime follows up to 50 TCP listeners per development container, including listeners bound to `127.0.0.1`. A server or a callback such as `http://localhost:1455/` gets a forward while it listens. |
| Requested (`request`) | `POST /cauldron/v1/network/open` requests a single TCP forward, for example to reach PostgreSQL at `localhost:5432` on the computer. A saved request survives restarts. It becomes active while a program listens and applies until closed or the container is removed. The engine allows 100 saved forwards. |

An automatic or requested forward normally takes the container port number. If another container has that number, the runtime looks for the next free one. Published mappings take priority. Preview remembers the previous number across program restarts while it remains available.

A connected bridge can fail to open a fixed published port because another program has it or the system denies it. The container can still start. `docker run`, `start`, `restart` and `compose up` report the failure as a warning. `docker ps` also shows the warning when its error output goes to a terminal and quiet mode is off. Leaving the bridge off produces no such warning. The full local build can still show the app in [Preview](#app-previews).

### Localhost in a terminal

In an ordinary container, `localhost` reaches only programs in that container's network stack. In a [development container](using/environments.md), Cauldron tries a local listener first. If none exists, a TCP connection to `127.0.0.1` or `::1` can reach a published or explicitly requested port that the environment may use.

Two restrictions prevent surprising connections. Automatic forwards from other containers can include debugger ports, so Cauldron excludes them. If a local program listens only on `127.0.0.1`, Cauldron refuses `::1` on that port.

The [bundled terminal](quick-start.md#open-a-terminal) can also reach published ports inside Cauldron. You can compare its view of `localhost` with your computer's by making the same request from both places.

1. With [`nginx:alpine`](using/containers.md#pull-and-run-an-image) available and port `8080` free, run `docker run -d -p 8080:80 nginx:alpine` in the bundled terminal. If you already have nginx running with that mapping, use it.
2. Once nginx is listening, run `curl localhost:8080` in the same terminal. Cauldron routes the request to nginx and returns its welcome page, even with the bridge off.
3. To reach nginx from your computer's terminal, connect the [bridge](installation/bridge.md) and check that it opened [port `8080`](using/networking.md#check-the-outside-port) for nginx. Run `curl http://localhost:8080/` there to see the same page.

If you started nginx for this example, select **Stop** on its row in **Containers** when you're done.

A server started directly in the bundled terminal gets no automatic forward to the computer or Preview. This keeps files in Cauldron Home private by default.

### Preview notices

When a new port appears, the editor checks whether it serves a web page before offering to open Preview.

The [editor](../extension/container-tools/src/open-ports.ts) probes new candidate ports with `HEAD /`. It can retry once after a refusal or a close without a response. On automatic forwards, it skips numbers from 32768 up on either side of the mapping. Known database, debugger and other non-web ports are excluded.

The [notification policy](../extension/container-tools/src/port-policy.ts) reads `remote.autoForwardPorts`, `remote.portsAttributes`, `remote.otherPortsAttributes` and `devcontainer.json`. Numeric ports (`5173`, `localhost:5173`) and ranges (`5000-5999`) match. Command-line regular expressions are ignored. Setting `"onAutoForward": "ignore"` or `"silent"` suppresses the probe and notice. `openPreview` opens Preview. `openBrowser` and `openBrowserOnce` behave like `notify`. These settings control notifications separately from the underlying port mappings.

## App previews

Preview opens a container's web page in the editor. Its address field shows the app's address, such as `localhost:8080`. Your installation determines how Preview reaches that address.

- **Full local build.** Each port has its own origin, such as `http://8080.cauldron.localhost:2739/`. A [service worker](../preview/README.md) handles requests even with the bridge off and can reach a listener bound only to container loopback. The runtime checks [preview access between environments](#preview-access-between-environments). Automatic forwards at `32768` and above get a hidden frame on demand, for example through a link or `env.asExternalUri`.
- **Static site or browser extension.** Preview uses `localhost` on the computer. This includes a locally served Pages archive. The bridge must be connected and have the matching TCP port open for the selected container. A published port on this route requires a server listening on the container's network address. For **Port unavailable**, check the [port mapping](using/networking.md#check-a-failed-connection).

To open the page in another tab, use [Preview's browser button](using/networking.md#how-preview-connects). For a desktop client, check the [outside port](using/networking.md#check-the-outside-port) the bridge opened. A working Preview alone doesn't tell you who owns `localhost:8080` on your computer.

### Preview access between environments

Suppose you have two environments open in a full local build. You can visit either app yourself. If a script in the first app tries to read the second app's data, Cauldron checks whether the first environment has [permission to reach the second](#network-isolation-between-environments). **Access** changes the rules for the container and its preview together.

These rules apply to preview URLs on the local page server. A separate `localhost` port opened by the bridge follows your computer's and browser's own rules. Other local programs can use that port.

| Request through a preview origin | Allowed access |
|---|---|
| `fetch`, scripts, pictures, workers and WebSockets | Ports accessible to the source container |
| A frame embedded by another page or an extension view | Same as the source container |
| Form submissions and scripted navigation to another port | Same as the source container |
| Typing an address, clicking a link, back, forward or reload | All environments |
| Return from another website, such as a sign-in page | All environments for top-level navigation only |

The browser supplies the source page. Each preview has its own origin, service worker and channel to the runtime. On first visit, installation of the service worker and the subsequent reload preserve the source. A page cannot wait on an unused port to inherit access when a different environment publishes it. A page that hides its identity can only request ports without an environment.

A [webview's origin](../editor/overlay/src/vs/code/browser/installedExtensions/views.ts) identifies the environment of its window. With `Referrer-Policy: strict-origin`, a website a view loads from can see that stable, opaque identifier.

The browser signals user activation with `Sec-Fetch-User`. A script can use a click for navigation, but cannot read the newly opened page. In the editor's embedded Preview, a page at the target origin first verifies that Cauldron owns the surrounding frame. The app receives nothing before that check.

A refused navigation names the environments involved and points to **Access**. In a separate tab the user can still open the destination. Automatic requests fail with a single notice. See [preview access tests](../preview/test/projects.test.ts).

## Local page server

The [local server](../server/README.md) provides separate proxies for registry operations and Git over HTTPS. They accept protocol-specific requests from the workbench. Containers cannot use them as general proxies. The [static Pages build](../tools/pages/README.md#static-host-limits) omits both, even with a standalone bridge.

By default the server starts the built bridge and relays the page's WebSocket at `/bridge`. It supplies the token itself. The page connects to its own origin without a loopback prompt. Other pages, including previews and webviews, cannot open this link. The server keeps its own port closed to containers even when other loopback destinations are allowed.

At startup, a container waits up to one second for the bridge to connect before choosing the available route.

---

[Technical reference](reference/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
