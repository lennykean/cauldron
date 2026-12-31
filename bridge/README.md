# cauldron-bridge

Cauldron runs containers inside a browser. A web page can download a file, but it can't open an SSH connection or listen on your computer's port `8080`. cauldron-bridge is a program you run on that computer to do both on behalf of your containers.

- **Going out.** When a container connects to an SSH server, the bridge opens the connection from your computer. The SSH client in the container handles sign-in and encryption.
- **Coming in.** When you publish an nginx container's port with `8080:80`, the bridge listens on `localhost:8080` if it's free. A desktop app can then reach nginx on port `80` inside the container.

Two containers on a shared network already have a path to each other through [Gossamer](../docs/how-it-works/network.md#gossamer), Cauldron's private network. Some programs can also download packages through Cauldron’s [web proxy](../docs/how-it-works/network.md#scry) without a bridge.

## Install from Cauldron

On the hosted site or in the browser extension, install [cauldron-bridge](../docs/installation/bridge.md) and connect it to the editor. You can run it without administrator rights. A [full local build](../server/README.md#cauldron-bridge-connection) normally starts its own bridge.

[Startup options](#run-cauldron-bridge) · [Bridge protocol](#link-format-version-1) · [Source build and tests](#build-and-test-the-bridge)

## Run cauldron-bridge

When you start the bridge yourself, you choose which copy of Cauldron may connect. For example, to use the browser extension, find its ID on your browser's extensions page. Replace `<id>` below with that ID and run the command in a terminal on your computer.

Use the [installed path](../docs/installation/bridge.md#download-and-install) if the program isn't on `PATH`. For a web page, use the page's origin in place of `chrome-extension://<id>`.

```sh
cauldron-bridge --origin chrome-extension://<id>
```

Leave the terminal open. Unless you supplied a token, the bridge prints a new one. Keep it private. In the editor, open **Cauldron Settings** > **Bridge** and connect using the [access token](../docs/installation/bridge.md#stop-or-reconnect).

To have the editor supply the token and fill in the origin for you, select **Turn On cauldron-bridge…** in the command palette and follow the [connection steps](../docs/installation/bridge.md#start-and-verify-the-connection). The local page server manages its own token.

| Option | Meaning |
|---|---|
| `--origin <ORIGIN>` | Lets this page or extension connect. Required. Can be used more than once |
| `--port <PORT>` | WebSocket port on `127.0.0.1`. Defaults to `22853` |
| `--token-file <FILE>` | Reads the token from a file. Without it, the token comes from `CAULDRON_BRIDGE_TOKEN`, or the bridge makes a new one at each start |
| `--allow <RANGE>` | Lets containers reach a private address or range, such as `192.168.1.0/24`. Can be used more than once |
| `--allow-private` | Allows private, shared, link-local, loopback and reserved ranges listed in [policy.rs](src/policy.rs), including the computer’s own addresses |
| `--closed <PORT>` | Always blocks this port on your computer, even for an allowed address. You can repeat the option. The bridge always blocks its own port. |
| `--dns <ADDRESS>` | Send name lookups to this server instead of the computer’s default resolver. |
| `--mtu <BYTES>` | The largest packet on the link. The default is 65535 |
| `--until-eof` | Stops when standard input closes, including when the parent process exits |
| `--verbose` | Prints a line for each connection |

## Connection and destination rules

There are two separate decisions. Which pages may use this bridge? Which destinations may their containers reach? The origin, host and token identify the client. The address rules limit outgoing connections.

The WebSocket listener binds to `127.0.0.1`. Published ports also accept only local clients, even for a mapping such as `0.0.0.0:8080:80`. On macOS, publishing a TCP port below 1024 can require a listener on all interfaces. Other computers can see that port open, but [the listener](src/net.rs) resets their connections before passing any data.

- Origin must match an allowed page or extension. A missing or `null` origin is refused.
- Host must be `127.0.0.1` or `localhost`. A domain pointing at loopback fails this check.
- Token authentication is required because local programs can set an arbitrary origin. Use at least 16 characters. A page sends the token to the process listening at the address, which could be another user's program if it started first. The page server supplies `Authorization: Bearer TOKEN` when forwarding the connection. In that case the bridge ignores the token in `hello`.
- Destinations exclude private, shared (`100.64.0.0/10`), link-local, loopback and reserved addresses by default, including this computer's public addresses. Multicast and broadcast are always blocked. An `--allow` exception applies to every container using this bridge. It can allow more than one port.
- DNS returns an empty address list for a blocked destination and hides its reverse name. The bridge checks the address again before connecting. A refusal identifies the blocked destination and, when possible, the option that allows it.

## Link format, version 1

Cauldron's [bridge client](#browser-client) and [bridge server](#bridge-server-implementation) share one connection for all the containers in an engine. The client opens a WebSocket to `ws://127.0.0.1:22853/` by default. The two sides use it for two different jobs.

- **Managing the connection.** JSON messages let the client identify itself, look up names and ask the bridge to open or close a port.
- **Carrying traffic.** Each binary message carries one IPv4 packet. The client and server both use [smoltcp](https://github.com/smoltcp-rs/smoltcp), a Rust networking library, to send and receive these packets. The server relays the data over ordinary sockets on your computer.

For example, two nginx containers might both listen on port `80`. The bridge needs to know which one should receive a request to `localhost:8080`. When [Cauldron](../machine/src/open-ports.ts) requests that mapping, the client assigns it a unique port number on the shared connection (`client_port`). The client remembers which container's port `80` that number represents.

If port `8080` is busy, the bridge reports the error in `published` and leaves other mappings intact. When the port is free, the bridge can accept desktop connections as shown below.

```mermaid
---
title: Publishing a port on an established bridge connection
---
sequenceDiagram
    participant Engine as Cauldron bridge client
    participant Native as Native bridge
    participant App as Desktop app
    Engine->>Native: publish TCP port 8080
    Note over Native: Bind 127.0.0.1 port 8080
    Native-->>Engine: published with port mapping
    App->>Native: Connect to localhost port 8080
    Native->>Engine: IPv4 packets for the assigned client port
    Engine-->>Native: IPv4 reply packets
    Native-->>App: Deliver the reply
```

### WebSocket handshake

The first message must be `hello` and arrive within 10 seconds. A client can include initial port mappings in this message.

```json
{
  "type": "hello",
  "version": 1,
  "token": "0123456789abcdef",
  "publish": [
    { "protocol": "tcp", "host_port": 8080, "client_port": 80 }
  ]
}
```

- `publish` can be left out.
- `token` is ignored if the WebSocket was opened with the right `Authorization` header. A wrong header gets HTTP status 403.
- `protocol` is `tcp` or `udp`. The default is `tcp`.
- `host_port` 0 asks for any free port.

The `welcome` message supplies the link addresses, MTU and results for the requested ports.

```json
{
  "type": "welcome",
  "version": 1,
  "address": "10.228.53.2",
  "gateway": "10.228.53.1",
  "dns": "10.228.53.1",
  "mtu": 65535,
  "ports": [
    { "protocol": "tcp", "host_port": 8080, "client_port": 80 }
  ]
}
```

`ports` has one entry for each requested port, in the same order. If a port could not be opened, its entry also has an `error` text. The other ports still work.

Both sides ignore fields that they do not know.

### IPv4 packets

After the welcome, each binary message is exactly one IPv4 packet, in both directions.

- The source address must be the client's `address`.
- A packet can be as large as `mtu`. With the default of 65535, every IPv4 packet fits, so nothing is ever split. The bridge ignores fragments.
- Checksums must be correct.
- The bridge ignores packets that break these rules. It does not close the connection.

The link has only two ends. There is no subnet, and every client gets the same address, because clients cannot see each other.

### Connection and DNS errors

| Situation | The client gets |
|---|---|
| The port is closed | A TCP reset, or ICMP 3/3 for UDP |
| The address cannot be reached | ICMP 3/0 or 3/1 |
| No reply from the remote server | The client chooses how long to wait, then sends a TCP reset to end the attempt. |
| The bridge does not allow the address | ICMP 3/13 (administratively prohibited) |
| A name leads to an address that is not allowed | An empty DNS answer. If the query used EDNS, it includes error 15 (blocked) and a text |
| Somebody asks for the name of such an address | "No such name", with the same explanation |

The bridge accepts a TCP connection only after it has reached the server. This way, a closed port looks closed.

### Publish and unpublish ports

The client can send `publish` and `unpublish` at any time after `welcome`.

```json
{ "type": "publish", "ports": [{ "host_port": 8081, "client_port": 80 }] }
{ "type": "unpublish", "ports": [{ "host_port": 8081, "client_port": 80 }] }
```

The bridge answers with `published` or `unpublished`, and with `ports` as in the welcome. Closing a port does not end connections that are already open.

### WebSocket rejection and close codes

A disallowed origin or host gets HTTP status `403` before the WebSocket opens. Browsers withhold the reason from the page. Once connected, clients receive a close code and a reason.

| Code | Meaning |
|---|---|
| 4400 | The message is not valid, or it is too large |
| 4401 | The token is wrong or missing |
| 4408 | No hello message arrived in time |
| 4426 | The bridge does not speak this version |
| 4429 | Too many clients. The limit is 16 |
| 1001 | The bridge is shutting down |

### Client implementation guidelines

Other clients should follow the same guidelines as the [browser client](#browser-client).

- Choose a different `client_port` for each published port. All containers share the client's address, so two containers that both use port 80 cannot be told apart by port alone.
- Watch `bufferedAmount` when sending. The browser never makes the page wait.
- Allow a TCP window of 1 MB, like the bridge does. One connection cannot be faster than one window per round trip.
- With smoltcp 0.14, use `client/src/window.rs`. Without it, a connection can hang forever when all buffers are full.

### Protocol design changes

| Change | Reason |
|---|---|
| Ports can change while connected | wci has one link for all containers. Without this, starting a container with a port would cut every open connection |
| Each port reports its own error | One busy port should not take the whole network down |
| The MTU is 65535 instead of 1500 | It was three to four times faster in Docker, and nothing has to be split |
| Close codes | The client can react to a wrong token without reading the text |

## Build and test the bridge

The integration tests route traffic from a Debian container through the bridge. That lets you test both outgoing requests and connections to a server in the container.

After [development setup](../docs/development/README.md), run the commands for your platform in `bridge/`. You'll need Node.js and Docker.

For Linux and Windows, build both programs and test the Linux build in Docker.

```sh
node build.mjs
node test/run.mjs
```

On Windows, you can also run `node test/run.mjs --windows` to test the executable on your PC.

On macOS, install Rust on the Mac first. The build also produces the Linux programs the tests use.

```sh
rustup target add aarch64-unknown-linux-musl   # x86_64-unknown-linux-musl on an Intel Mac
node build.mjs macos          # builds the macOS program, and the Linux programs for the tests
node test/run.mjs --macos     # tests the macOS program on this Mac
```

The test container's only network connection is a TUN device. A relay carries packets between that device and the bridge. The suite exercises `curl`, `dig`, `ping`, `apt-get` and nginx on a published port. See [test/lab.mjs](test/lab.mjs).

### Additional build and test commands

| Command | What it does |
|---|---|
| `node build.mjs native` | Only builds the program for this PC. This needs Rust, and no Docker |
| `node build.mjs check` | Checks formatting, lints and unit tests. On Windows, the unit tests also run on the PC itself |
| `node build.mjs check-macos` | The same on a Mac, without Docker |
| `node test/speed.mjs` | Compares the bridge with a direct connection. Add `--windows` for the .exe |
| `node test/browser.mjs` | Uses the bridge from a real Chrome on Windows, without a window |
| `client/build.sh` | Builds the [browser client](#browser-client) |

The builds and tests keep two Docker images and two volumes to speed up later runs. When no build depends on them, remove them with these commands.

```sh
docker image rm cauldron-bridge-build cauldron-bridge-test
docker volume rm cauldron-bridge-cargo cauldron-bridge-target
```

## Build the installers

From the repository root on macOS, use Node, Apple Command Line Tools and the project's Docker VM. Choose a new output folder. The Windows build downloads Rust and Debian packages in Docker.

```sh
node tools/setup.ts
. tools/env.sh
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
mkdir -p .work
bash bridge/install/build.sh .work/bridge-installers
node tools/package-bridge.mjs --verify .work/bridge-installers
CAULDRON_BRIDGE_INSTALLERS="$PWD/.work/bridge-installers" tools/build.sh
```

For separate builds, run `bash bridge/install/linux.sh RAW`, `bash bridge/install/macos.sh RAW` and `bash bridge/install/windows.sh RAW`. Collect the four installers in `RAW` and run `node tools/package-bridge.mjs RAW .work/bridge-installers` in place of the combined installer build. Both routes add `installers.json` with file sizes and SHA-256 digests. See [Pages packaging](../tools/pages/README.md).

## Bridge performance

Measured on 2026-12-22 on a Ryzen 9 3950X with Wi-Fi. Other work was using the PC and Docker's four CPUs at the same time. The values are medians. `node test/speed.mjs` repeats the measurements and explains the method.

| | Direct | Through the bridge |
|---|---|---|
| Download from a simulated server, 20 ms away, 500 Mbit/s | 31.9 MB/s | 31.7 MB/s |
| The same with 200 Mbit/s and 0.05% packet loss | 18.5 MB/s | 18.5 MB/s |
| Fastest download, Linux build in Docker | 2761 MB/s | 669 MB/s |
| Fastest download, .exe on Windows, two runs | 2531 and 1026 MB/s | 467 and 293 MB/s |
| Opening a connection, Linux build in Docker | 0.17 ms | 0.80 ms |
| Opening a connection, .exe on Windows | 0.31 ms | 0.72 ms |

- Downloads from the internet show no clear difference. The Wi-Fi changed so much between runs that either side could win. The simulated server is the better comparison, because both variants lose exactly the same packets there.
- Pings to 1.1.1.1 took 23.8 ms directly and 24.3 ms through the bridge in Docker (averages of 200). On Windows, they took 23.8 ms and 24.8 ms (averages of 90).
- See [browser client performance](#browser-client-performance) for the Chrome and Node measurements.
- In the memory test, 1000 open connections use 15 MB on Linux and 20 MB on Windows. Windows also sets 2 GB aside for them. That is not memory in use, but it counts towards the limit that Windows has for all programs together.

## Chrome loopback permission

In the `node test/browser.mjs` check with Chrome 159, the browser applied its own loopback permission before the bridge could check the connection.

| Where the client runs | Result |
|---|---|
| Extension, in a page or in the background worker | Connects. No permission is needed |
| Page on 127.0.0.1 | Connects |
| Public https page | Blocked until it has the `loopback-network` permission |

## Bridge server implementation

The server runs on your computer. Once it accepts a browser connection, it assigns a session to that client. The session reads each message and sends it to the code responsible for the requested operation.

| File | Part |
|---|---|
| `server.rs` | Accepts WebSockets, and checks host, origin and token |
| `session.rs` | One client. Sorts its packets, and starts a task for each new connection |
| `tcp.rs` | Relays one TCP connection |
| `udp.rs`, `ping.rs`, `dns.rs` | Send UDP datagrams and pings and look up hostnames |
| `policy.rs` | Decides which addresses are allowed |
| `packet.rs`, `protocol.rs` | Read and build packets and JSON messages |
| `net.rs`, `system.rs` | Open sockets and find the computer’s DNS servers. |

Each TCP connection has its own small smoltcp interface with one socket. smoltcp searches all sockets of an interface for every packet, so one shared interface would get slower with each connection.

All connections for a browser client share a queue to its WebSocket. If the client falls behind, the connections take turns waiting for space. This slows down the senders and limits the memory used by pending data.

In a 50 MB echo test, transfers sometimes stalled. With a full buffer, smoltcp 0.14 can discard the end of a packet it agreed to receive and then ignore acknowledgements. Both sides now advertise a smaller receive window. See [the window calculation](client/src/window.rs).

## Browser client

Cauldron's [bridge client](client/) runs in the browser. To Gossamer it offers familiar operations such as opening a TCP connection, sending a UDP datagram or pinging a host. To the bridge it sends IPv4 packets. The client uses a WebAssembly build of smoltcp that measured 90 KB. Two modules connect it to the rest of Cauldron.

| File | Part |
|---|---|
| [`machine/src/way-out-bridge.ts`](../machine/src/way-out-bridge.ts) | `BridgeWayOut` keeps the link up, looks up names and publishes ports |
| [`machine/src/bridge-link.ts`](../machine/src/bridge-link.ts) | Carries packets between Wasm and the WebSocket, and turns connections into streams |

For example, this is how the runtime asks the bridge for a TCP connection and gets streams for reading and writing data.


```ts
const way = new BridgeWayOut({ token, onChange: ({ status, message }) => show(status, message) });
const { readable, writable } = await way.connect({ address: '93.184.216.34', port: 80 });
```

- A program that does not read holds up only its own connection. Its data stays in the Wasm buffer, and TCP makes the sender wait.
- For TCP buffers, each of the first 64 connections can hold 1 MB that has arrived and 512 KB to send. Later ones get less, down to 64 KB in each direction. The system only provides what is really used. The bridge allows 2048 connections at once, and those can never use more than 456 MB.
- An idle TCP connection needs no polling timer. The client schedules work when smoltcp has a deadline or the WebSocket buffer is full.
- When the bridge is gone, all connections break. The page tries again after 0.25 seconds, and then less and less often, up to every 10 seconds. After a wrong token or version, it does not try again.
- On reconnect, the machine asks for each port again. It reports busy ports and retries them every 10 seconds while connected.
- When it cannot connect, a browser does not say why. The bridge may not run, may not allow the page, or Chrome may require [loopback permission](#chrome-loopback-permission).

### Build and test the client

To test the client, start in `bridge/` with Rust and `wasm-opt` installed. Build both sides first. If either binary is missing, the tests that need it skip and tell you why.

```sh
client/build.sh                             # into client/build/
node build.mjs macos                        # or without "macos" on other systems
cargo test --package bridge-client          # two ends of the library talk to each other
cd ../machine
node --test test/way-out-bridge.test.ts     # with the real bridge, in Node
node test/chromium/bridge.ts                # the same in a worker of a page. --speed also measures
```

### Browser client performance

Measured on 2026-12-23 on an M2 Max with macOS, over one connection to a server on the same PC. The values are medians of nine runs, or of three for the last two rows. Other work kept all cores busy at the same time.

| | Worker of a page in Chrome 159 | Node 25 |
|---|---|---|
| Download | 387 MB/s | 146 MB/s |
| Upload | 302 MB/s | 54 MB/s |
| Opening a connection | 0.3 ms | 0.6 ms |
| Memory for 1000 open connections | 38 MB | 38 MB |

The worker was idle for 62% of a download and 72% of an upload. These measurements do not isolate the costs of the bridge, Chrome's other processes or competing work.

### Client protocol limits

- Client requests to publish a port must specify `127.0.0.1`. This excludes `::1`.
- The client sees each visitor as `127.0.0.1` with a port assigned to distinguish connections. The visitor’s original port is unavailable.
- The link supports IPv4. For ICMP, clients can send pings and receive the [ICMP errors](#connection-and-dns-errors).

## Bridge limits and test coverage

The original platform checks covered Linux, Windows and macOS. After the macOS changes the Windows binary was only compiled. [Each client session](src/session.rs) allows up to 2048 TCP connections, 1024 UDP flows, 256 pings and 256 DNS lookups at once.

- IPv4 only. Sites that only have IPv6 cannot be reached.
- For DNS on Windows, the bridge asks the name servers of the network adapter that leads to the internet. On macOS and Linux, it asks the ones in `/etc/resolv.conf`. It does not use the hosts file, or the extra rules that some VPNs add.
- With UDP, a program only gets answers from the address it sent to. This is too strict for some peer-to-peer programs.
- traceroute does not work, because the bridge does not pass on errors from routers along the way.
- macOS checks (`node test/run.mjs --macos`) ran on macOS 27.3.1 with an M2 Max and Docker in Colima. The bridge started from a terminal. Other startup methods, Intel Macs, VPNs and the macOS firewall were not tested. These checks did not measure speed.
- Published ports on macOS can only be below 1024 for TCP. Firewall prompts on those ports remain untested. macOS also lets only 128 new connections wait for a program. When 1000 arrived at once on a busy Mac, it sometimes reset a part of them. This also happened to a test program that did nothing but accept.
- The native WebSocket listener has no transport encryption and accepts only local connections. Run it on the computer with the browser.
- Browser client coverage excludes other browsers, the complete extension and Windows. The [loopback permission check](#chrome-loopback-permission) exercises only the connection step.
- Only the Linux tests cover `--allow` with a private web server and a public address belonging to the host. On Windows and macOS the host cannot reach the container address, and adding a public address requires administrator rights.
