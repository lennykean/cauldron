# Container networking

[Documentation](README.md) / [Technical reference](reference/README.md)

Gossamer connects programs inside Cauldron. [Gitea and nginx](how-it-works/network.md) illustrate the difference between a service address, a preview and a port on the computer. For editor steps, see [Networking, published ports and Preview](using/networking.md).

- **Inside Chrome** — [Gossamer](#gossamer), [routing](#connection-routing), [name resolution](#name-resolution) and [project isolation](#network-isolation-between-projects)
- **Into containers** — [Ports](#ports), [app previews](#app-previews) and [cross-project preview access](#cross-project-preview-access)
- **Outside Chrome** — [Scry](#scry), [cauldron-bridge](#cauldron-bridge) and [local page server](#local-page-server)

## Gossamer

The [container engine](how-it-works/engine.md), wci, sets up container networks and assigns their addresses and aliases. Each Compose project gets its own network by default. `cauldron network create` adds a user-defined network.

[Baba Yaga](how-it-works/kernel.md) handles socket calls such as `connect` and `send`. For a connection between services on one network, the kernel joins the sockets through buffers in shared memory. A packet capture on the computer with a tool such as `tcpdump` cannot see these connections. Use **Live Network** to [inspect this traffic](using/networking.md#connect-services-and-inspect-traffic).

By default each container has its own loopback address and its own ports. With `network_mode: service:db` or `--network container:NAME`, two containers share a network stack, including `localhost`. Development access stays specific to each container. See [project access boundaries](logins.md#project-access-boundaries) and the [kernel network interface](machine.md#gossamer-virtual-network).

### Connection routing

The kernel handles loopback and addresses on directly connected networks. [`Gateway`](../machine/src/outside.ts) handles traffic sent to the gateway, including connections to the computer and external services. The first applicable route determines where a TCP connection goes.

| Destination | Route |
| --- | --- |
| Container address on a shared network | Directly to its listening socket |
| A server covered by [Git sign-in](logins.md#git-over-https) | The Git gateway handles configured requests and forwards them over HTTPS |
| `scry` on port `80` | Scry, even when the bridge is connected |
| A published or explicitly forwarded port at the host address | The destination container, subject to project access |
| Another external address with a connected bridge | The bridge, subject to its destination rules |
| Public HTTP on port `80` without a bridge | Scry |
| Other external traffic without a bridge | The connection fails with `ENETUNREACH`. Cauldron reports the destination. |

In Node, tests and command-line clients can use [host sockets](../machine/src/way-out-node.ts) with private address checks in place of the browser's bridge connection. The [gateway tests](../machine/test/outside.test.ts) cover routing with and without the bridge.

### Network isolation between projects

Keep a database with the project that uses it. In the [Gitea example](using/compose.md#run-gitea-with-postgresql), the Compose file defines both services. Gitea connects to `db:5432` on their shared network without publishing the database port or granting access to another project. A project can also define a service in its `.cauldron` file or start it from the project terminal.

On the default network named `bridge`, the engine keeps each project separate by address, name and broadcast. Clients see one network with unique addresses. Standalone containers started outside a project share their own part. This virtual network is independent of the native `cauldron-bridge` program.

A project can reach its own published ports even from another of its networks. By default, another project gets a connection refusal whether it uses `host.docker.internal`, its gateway, a loopback alias or `localhost` forwarding. The check still applies with `--allow 127.0.0.1` and to automatically opened ports. Containers outside projects can reach published ports across projects.

The [permissions](../core/crates/wci-core/src/access.rs) under **Access** > **Other projects** cover the other project's files, secrets, logins, containers and ports. **Everything in Cauldron** covers all containers, volumes and files. This broader permission also covers ports published by containers outside any project, such as a database started from the bundled terminal with the mapping `5432:5432`. These permissions apply beyond the database port.

With **Asks first**, a connection can wait for a decision until the program gives up or the request times out. The [runtime](../machine/src/network.ts) asks the engine with `POST /cauldron/v1/access/port` and caches approval for the pair of containers for one second. Revoking access leaves existing connections open. Access does not merge the two parts of `bridge`. Direct connections between containers require a shared network. See [project isolation tests](../core/crates/wci-core/tests/projects.rs).

### Name resolution

The [name server](../machine/src/dns.ts) at `127.0.0.11` looks up service names and aliases on the container's networks first. It also knows `scry` and `host.docker.internal`. A container attached only to internal networks gets no external DNS answers and sends no queries outside.

The gateway can look up external names over a connected bridge. External lookups return only IPv4 addresses. A browser alone does not expose the IP addresses it resolves. Without the bridge, Gossamer assigns eligible external names [placeholder addresses](../machine/src/placeholders.ts) from `198.18.0.0/15`. Each container can introduce up to 16,384 names. The address lets the gateway recover the hostname for Scry or a refusal message such as “This app tried to reach api.stripe.com. Turn on cauldron-bridge to allow it.” The runtime saves the mapping with its state and can resolve a cached placeholder after the bridge connects.

`host.docker.internal`, `gateway.docker.internal` and the Compose value `host-gateway` refer to `192.168.65.254`. The gateway of a container network also represents this computer. Cauldron routes [permitted published ports](#network-isolation-between-projects) internally without a bridge. Reaching a service listening on the computer's own loopback interface requires a bridge started with `--allow 127.0.0.1`.

## Scry

[Scry](../scry/README.md) is an HTTP proxy available in the page and extension. The special hostname `scry` keeps the first request inside Chrome. The path names the upstream scheme and destination.

```
http://scry/https/github.com/torvalds/linux.git
```

Chrome fetches `https://github.com/torvalds/linux.git` and checks the site's certificate. The explicit `scry` host matters because a plain request addressed to `http://github.com` could leave the computer unencrypted when the bridge is on.

### HTTPS client configuration

An ordinary HTTPS client encrypts its request before the kernel sees it. Scry has to receive readable HTTP to construct a browser request. [Tool settings](../machine/src/tool-settings.ts) supply defaults when the runtime starts a program. An image or user setting takes precedence over the corresponding Scry default.

| Tool | Handling |
| --- | --- |
| Cauldron's curl and Git in `/opt/cauldron` | A placeholder address selects Scry. For a real external address, the client encrypts the connection itself. Both preserve the site's original HTTPS URL for passwords and cookies. See [curl proxy support](../cli/tools/curl/README.md). |
| Cauldron's wget | [BusyBox rewrites HTTPS URLs](../kernel/busybox/patches/0005-wget-through-scry.patch) through Scry with or without the bridge. |
| Git for servers where [Cauldron signs in](logins.md#git-over-https) | In eligible containers a Git setting rewrites a URL such as `https://github.com/` to `http://github.com/`. The Git gateway intercepts that request inside Chrome and forwards it over HTTPS. The full local server supplies the Git proxy. |
| Git supplied by the image | In the Chrome extension with the bridge off, the runtime adds the Git URL rewrite below. |
| npm, pip and uv | With the bridge off, their package indexes point to Scry. It rewrites download links in npm and PyPI indexes. On a web page the default also disables npm's audit request because the registry refuses it. |
| Go | With the bridge off, `GOPROXY` and `GOSUMDB` use Scry. |
| apt | HTTP repositories on port `80` need no client setting. The site must still accept the request. |

The extension supplies this Git configuration when the image has no competing `GIT_CONFIG_COUNT`.

```sh
GIT_CONFIG_COUNT=1
GIT_CONFIG_KEY_0=url.http://scry/https/.insteadOf
GIT_CONFIG_VALUE_0=https://
```

### Request privacy and access rules

Scry omits the browser's cookies and stored logins. Credentials supplied by the program can still accompany a request. Scry reports the destination and reason for a refusal without logging request contents.

Scry rejects private addresses by default. For hostnames, it asks Chrome to restrict the request to public destinations. Chrome may establish a connection before checking the address. See [limits of browser address checks](../scry/README.md#limits-of-browser-address-checks).

### Scry limitations

- Scry has no general WebSocket transport. [Preview handles app WebSockets separately](../preview/README.md#request-routing-to-containers).
- The extension can recover headers and redirect details hidden by `fetch`. A web page relies on the browser to follow redirects and cannot read `Set-Cookie`.
- Scry buffers an upload until complete, up to 256 MiB by default.
- Plain `http://` stays HTTP. A secure page can block mixed-content requests.
- On a web page, each site must allow cross-origin reads. A reachable site that refuses the request produces `502` with `X-Scry-Error: site-refuses` and an event identifying the site.

The following results apply to the [Scry site checks](../scry/README.md#web-page-restrictions). Registry policies can change. Git access through the local page server uses its own proxy.

| Worked through Scry on a web page | Needed an extension or direct connection |
|---|---|
| npm, pip, uv, `go get` | Git with GitHub, apt, apk, cargo, gem, Composer, Maven |

## cauldron-bridge

The native Rust program runs on the computer with the browser and requires no administrator rights. A [WebSocket](../bridge/README.md#link-format-version-1) carries raw IPv4 packets in both directions. Both ends use smoltcp. The bridge opens ordinary host sockets for TCP and UDP, resolves names and handles ping. Containers do not get their own addresses on the physical network. For direct HTTPS connections the program inside the container controls TLS.

| Capability | Scry | cauldron-bridge |
| --- | --- | --- |
| Availability | Always available in the browser | Normally started by the full local server. Optional separate installation for the extension and static site. |
| curl, Git, apt, npm and pip | Subject to [tool configuration](#https-client-configuration) and browser access | Direct connections to permitted destinations |
| A program's own TLS, SSH, external databases, ping | Unsupported | Supported over IPv4 |
| Ports on the computer | None | Published and forwarded ports, when available |

### Connecting the bridge

A standalone bridge requires the page or extension origin and a matching token. Cauldron can generate the launch command and token or accept the token printed at startup. Chrome may also ask a public web page for loopback permission. The extension does not need that prompt. The [local page server](#local-page-server) handles the token for its own bridge.

The built-in listener is local and unencrypted. The [custom bridge settings](../desktop/src/views/settings/bridge-section.tsx) accept local `ws://` or secure `wss://` addresses. A remote endpoint requires a separate encrypted connection. Ports open on the computer running the bridge.

The [status bar](../extension/container-tools/src/bridge.ts), [bridge tab](../desktop/src/views/bridge/bridge-view.tsx) and `cauldron bridge-on` share the engine's [`/cauldron/v1/network` state](docker-api.md#bridge-status-and-port-forwarding). The engine remembers the connection across restarts. The tab shows published ports, setup commands and refused destinations. Private destinations are blocked by default. A prohibited packet gets ICMP type 3, code 13. See [bridge options and rules](../bridge/README.md#connection-and-destination-rules).

### Reconnecting and retrying ports

If the bridge stops, its connections break and host ports close. A container waiting for a port can finish starting. On reconnection the browser requests the ports again. Each TCP mapping stays inactive until the bridge confirms it. Cauldron reports and retries busy ports separately for TCP and UDP. A UDP conflict does not block a TCP preview on the same number. See [bridge connection tests](../machine/test/way-out-bridge.test.ts).

## Ports

[OpenPorts](../machine/src/open-ports.ts) tracks the container, the port a program listens on and the outside number for each mapping. The [network API](docker-api.md#bridge-status-and-port-forwarding) reports the TCP mappings and whether each has opened on this computer.

| Source | Lifetime and behavior |
| --- | --- |
| Published (`settings`) | A mapping such as `-p 8080:80` applies while the container runs. It can exist before nginx is listening. The runtime automatically asks a connected bridge to bind `127.0.0.1:8080` even for `-p 0.0.0.0:8080:80`. Only local clients can use it. See the [macOS exception for low ports](../bridge/README.md#connection-and-destination-rules). |
| Automatic (`program`) | With `"OpenPorts": true` in `HostConfig`, the runtime follows up to 50 TCP listeners per development container, including listeners bound to `127.0.0.1`. A server or a callback such as `http://localhost:1455/` gets a forward while it listens. |
| Requested (`request`) | `POST /cauldron/v1/network/open` requests a single TCP forward, for example to reach PostgreSQL at `localhost:5432` on the computer. A saved request survives restarts. It becomes active while a program listens and applies until closed or the container is removed. The engine allows 100 saved forwards. |

An automatic or requested forward normally takes the container port number. If another container has that number, the runtime looks for the next free one. Published mappings take priority. Preview remembers the previous number across program restarts while it remains available.

A connected bridge can fail to open a fixed published port because another program has it or the system denies it. The container can still start. `docker run`, `start`, `restart` and `compose up` report the failure as a warning. `docker ps` also shows the warning when its error output goes to a terminal and quiet mode is off. Leaving the bridge off produces no such warning. The full local build can still show the app in [Preview](#app-previews).

### Localhost in a terminal

For an ordinary container, `localhost` refers to its own network stack. In a development container, a local listener also takes precedence. If there is none, a TCP connection to `127.0.0.1` or `::1` can reach a published or explicitly requested port the project may use. Automatic forwards from other containers are excluded because they can include debugger ports. If the local program listens only on `127.0.0.1`, a connection to `::1` on that port is refused.

The bundled Cauldron terminal can reach published ports even with the bridge off. With the image available and port `8080` free, run `docker run -d -p 8080:80 nginx:alpine`. Once nginx is listening, `curl localhost:8080` in the same terminal returns the welcome page.

A server started directly in the bundled terminal gets no automatic forward to the computer or Preview. This keeps files in Cauldron Home private by default.

### Preview notices

The [editor](../extension/container-tools/src/open-ports.ts) probes new candidate ports with `HEAD /`. It can retry once after a refusal or a close without a response. On automatic forwards, it skips numbers from 32768 up on either side of the mapping. Known database, debugger and other non-web ports are excluded.

The [notification policy](../extension/container-tools/src/port-policy.ts) reads `remote.autoForwardPorts`, `remote.portsAttributes`, `remote.otherPortsAttributes` and `devcontainer.json`. Numeric ports (`5173`, `localhost:5173`) and ranges (`5000-5999`) match. Command-line regular expressions are ignored. Setting `"onAutoForward": "ignore"` or `"silent"` suppresses the probe and notice. `openPreview` opens Preview. `openBrowser` and `openBrowserOnce` behave like `notify`. These settings control notifications separately from the underlying port mappings.

## App previews

- **Full local build** — Each port has its own origin, such as `http://8080.cauldron.localhost:2739/`. A [service worker](../preview/README.md) handles requests even with the bridge off and can reach a listener bound only to container loopback. The runtime checks [cross-project preview access](#cross-project-preview-access). Automatic forwards at `32768` and above get a hidden frame on demand, for example through a link or `env.asExternalUri`.
- **Static site or Chrome extension** — Preview uses `localhost` on the computer. This includes a locally served Pages archive. The bridge must be connected and have the matching TCP port open for the selected container. A published port on this route requires a server listening on the container's network address. For **Port unavailable**, [check the port mapping](using/networking.md#check-a-failed-connection).

### Cross-project preview access

On the local page server, the [project access check](#network-isolation-between-projects) for a container also applies to its preview. **Access** changes the rules for both. A separate `localhost` port opened on the computer by the bridge is subject to the computer's and browser's own rules. Other local programs can use that port.

| Request through a preview origin | Allowed access |
|---|---|
| `fetch`, scripts, pictures, workers and WebSockets | Ports accessible to the source container |
| A frame embedded by another page or an extension view | Same as the source container |
| Form submissions and scripted navigation to another port | Same as the source container |
| Typing an address, clicking a link, back, forward or reload | All projects |
| Return from another website, such as a sign-in page | All projects for top-level navigation only |

The browser supplies the source page. Each preview has its own origin, service worker and channel to the runtime. On first visit, installation of the service worker and the subsequent reload preserve the source. A page cannot wait on an unused port to inherit access when a different project publishes it. A page that hides its identity can only request ports without a project.

A [webview's origin](../editor/overlay/src/vs/code/browser/installedExtensions/views.ts) identifies the project of its window. With `Referrer-Policy: strict-origin`, a website a view loads from can see that stable, opaque identifier.

The browser signals user activation with `Sec-Fetch-User`. A script can use a click for navigation, but cannot read the newly opened page. In the editor's embedded Preview, a page at the target origin first verifies that Cauldron owns the surrounding frame. The app receives nothing before that check.

A refused navigation names the projects involved and points to **Access**. In a separate tab the user can still open the destination. Automatic requests fail with a single notice. See [preview access tests](../preview/test/projects.test.ts).

## Local page server

The [local server](../server/README.md) provides separate proxies for registry operations and Git over HTTPS. They accept protocol-specific requests from the workbench. Containers cannot use them as general proxies. The [static Pages build](../tools/pages/README.md#static-host-limits) omits both, even with a standalone bridge.

By default the server starts the built bridge and relays the page's WebSocket at `/bridge`. It supplies the token itself. The page connects to its own origin without a loopback prompt. Other pages, including previews and webviews, cannot open this link. The server keeps its own port closed to containers even when other loopback destinations are allowed.

At startup, a container waits up to one second for the bridge to connect before choosing the available route.

---

[Technical reference](reference/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
