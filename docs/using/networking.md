# Networking, published ports and Preview

[Documentation](../README.md) / [Using Cauldron](README.md)

Containers on the same network can talk to each other inside Cauldron. For an outgoing connection like SSH, connect [cauldron-bridge](../installation/bridge.md). This program runs on your computer and also lets desktop apps reach your containers on `localhost`.

| From | How to connect |
| --- | --- |
| Another container on a network you or Compose created | Use the [container name](#send-a-request-between-two-containers) or [Compose service name](#connect-services-and-inspect-traffic) and the internal port, such as `db:5432`. |
| A container in another environment | Check [access between environments](../networking.md#network-isolation-between-environments) first. The default network, `bridge`, can list containers together even when Cauldron isolates them from one another. |
| The editor | Open [Preview](#open-preview) from a published port. A full local build routes the request internally. Other installations need the bridge. |
| A desktop app | Connect to the [`localhost` address](#check-the-outside-port) the bridge opened for your container. |
| A container reaching the internet | Supported tools can fetch web content through the [web proxy](#reach-the-internet-or-a-private-address). Use the bridge for direct connections. |

## Send a request between two containers

On a network you create, Cauldron lets containers find each other by name.

To see how that works, you'll start a web server in a container named `greeter`. A second container will use that name to fetch a page from `http://greeter:8080/`.

Run the commands below in the [bundled terminal](../quick-start.md#open-a-terminal). Both containers use `cauldron/terminal`, the same image that runs your shell. If you haven't opened Cauldron yet, you can follow along on the [hosted site](https://lennykean.github.io/cauldron/).

If you already have a network named `demo-net` or a container named `greeter`, substitute an unused name throughout the example, including in the URL.

First, create a network for the two containers. The command prints the network ID.

```sh
docker network create demo-net
```

Start the server on `demo-net`. The shell command inside `greeter` prepares a one-line page and uses `nc` to serve it once on port `8080`. The `-d` option leaves the server running in the background.

```sh
docker run -d --name greeter --network demo-net cauldron/terminal sh -c 'printf "HTTP/1.0 200 OK\r\n\r\nHello from greeter\n" | nc -l -p 8080'
```

When the prompt returns, start the second container on the same network. It runs `wget` to fetch the page and print the response.

```sh
docker run --rm --network demo-net cauldron/terminal wget -qO- http://greeter:8080/
```

You should see `Hello from greeter`. Now check what the server received.

```sh
docker logs greeter
```

Look for the request and the hostname the client used.

```http
GET / HTTP/1.1
Host: greeter:8080
```

Cauldron looked up `greeter` on `demo-net`, so the client could reach port `8080` directly. Neither container needed a port on your computer.

The client is gone because you used `--rm`. The server stopped after answering the request. To try again, run `docker start greeter` and repeat the `wget` command above. When you're done, remove the stopped server and the network.

```sh
docker rm -v greeter
docker network rm demo-net
```

## Publish a port

To open a container's web app in the editor, publish the port the app listens on. You can then click the port number to open Preview, Cauldron's built-in web view.

Try it with nginx. You'll map port `8080` outside the container to port `80` inside it, where nginx serves its welcome page. If [nginx](containers.md#pull-and-run-an-image) is already running with this mapping, open [Preview](#open-preview).

This example pulls `nginx:alpine` from Docker Hub and opens Preview; see [installation requirements](../installation/README.md#choose-an-installation).

Make sure port `8080` is free, then start nginx from either the editor or the terminal. Cauldron pulls `nginx:alpine` from Docker Hub if needed.

- **Editor.** In the [Run form](containers.md#pull-and-run-an-image) for `nginx:alpine`, enter `8080` in **Port outside** and `80` in **Port in the container**. Select **Run**.
- **Terminal.** Run the following command in the [bundled terminal](../quick-start.md#open-a-terminal).

```sh
cauldron run -d -p 8080:80 nginx:alpine
```

## Open Preview

In the **Containers** sidebar, select **Show All Containers**. On the nginx row, select the linked number under **Ports**. If you used the mapping above, that's `8080`.

The nginx welcome page in Preview confirms that the mapping works. When you're done, select **Stop** on the nginx row. If the page doesn't load, check the [connection](#check-a-failed-connection).

### How Preview connects

Preview displays `localhost:8080` for the nginx example. Whether you can paste that address into a separate browser tab depends on how Preview reaches the container.

| Installation | Preview connection |
| --- | --- |
| Full build on the [local page server](../../server/README.md) | Preview uses a separate address for each port. It can reach nginx even if another program owns port `8080` on your computer. |
| Static site, including a locally served Pages archive, or [browser extension](../installation/extension.md) | The bridge must be connected and have the TCP port open on your computer for this container. |

To open the same app in a browser tab, use Preview's button. **Open in Browser** uses the local page server's preview address. If the bridge has opened the port for nginx, the button reads **Open localhost:8080** and uses that address instead.

Use **Open Ports** beside the address to switch ports. In the [Gitea example](compose.md#run-gitea-with-postgresql), the web server is usually on port `3000`. Select the container name to see its logs.

### Check the outside port

Open **Cauldron Settings** > **Bridge** > **Inbound access**. Find your container and check its `localhost` address and status. **Open Bridge** takes you to the **cauldron-bridge** tab, which lists only published ports.

For automatic forwards, both the **Ports** column and **Inbound access** hide outside numbers from `32768` up and forwards to known debugger ports in the container. Preview's **Open Ports** includes these TCP mappings. A hidden port can still be open on your computer.

### Check a failed connection

- **cauldron-bridge required.** Connecting the bridge allows apps on your computer to reach open ports across this engine. Select **Allow Mac apps…** or **Allow PC apps…** and start the [bridge](../installation/bridge.md#start-and-verify-the-connection).
- **Port unavailable.** Check the [outside port](#check-the-outside-port). If the system denies a published port or another program uses it, choose another [outside number](#publish-a-port).
- **Preview works but the desktop app cannot connect.** If the outside port is open, check the server's listening address in the container. A server listening only on `127.0.0.1` can answer a full local Preview but cannot accept a bridge connection through a published port.
- **No response from the app.** Check **Logs** and confirm that the server listens on the mapped container port. If it stopped in a running dev environment, restart the app from [Preview](#restart-an-app-from-preview).

### Change a port mapping

When you create a container, you can leave **Port outside** blank for Cauldron to choose a free port.

To change ports on an existing standalone container, choose **More** > **Variables and Ports…** when available. Finish any running jobs before you select **Apply and Restart**. For a [Compose](compose.md) service, edit `ports` in the Compose file and apply the change.

### Inspect a mapping from the terminal

To inspect every TCP port mapping, outside port status and refusal from the [bundled terminal](../quick-start.md#open-a-terminal), run:

```sh
cauldron bridge-status --format json
```

Match your container ID from `docker ps` against the `ports` (`container`, `port`, `hostPort`, `onThisPc`) and `refused` lists described in [Bridge status and port forwarding](../docker-api.md#bridge-status-and-port-forwarding).

## Forward a port on a running container

Cauldron automatically forwards TCP ports while programs in the [development container](environments.md) listen on them. The outside number can change if another container already uses it. If a forward seems to be missing, check the [outside port](#check-the-outside-port) before adding a request.

Other services in the same environment normally need a published port or an explicit forward for desktop access. In the [Gitea example](compose.md#run-gitea-with-postgresql), Gitea reaches PostgreSQL at `db:5432` on the Compose network. To connect a desktop database client to that database, connect the [bridge](../installation/bridge.md) and add a forward. This leaves the Compose file unchanged.

1. Open **Cauldron Settings** > **Bridge** > **Inbound access**.
2. Choose the PostgreSQL container under **Container**. Enter `5432` in **TCP port** and select **Forward port**.
3. Find the row for that container and its internal port `5432`. **Port in use** means another program may answer at the listed address. **Inactive** means the forward isn't ready. If you see either status, check the [connection](#check-a-failed-connection) before continuing.
4. Once the row shows a `localhost` address without either warning, use its host and outside port in your database client. The outside port can differ from `5432`. In the terminal, check that the [`onThisPc` field](#inspect-a-mapping-from-the-terminal) says `open`.

A saved forward survives restarts. **Inactive** can mean the bridge is off or the service is not listening. **Unsaved** means the request could still be active despite a failed save. Select **Remove forward** to cancel a request, even while inactive. The engine stores up to 100 requests. If you see **Forward limit reached**, remove an unused request before adding another.

Ports marked **Automatic** follow the program. Ports marked **Published** come from the container configuration.

## Restart an app from Preview

If your server stops while the development container keeps running, Preview can show **No server listening on port 3000**. In a trusted workspace with just the environment folder open, you can restart the server from Preview.

- **Run Startup Task**, when available, reruns the single command configured in [`dev.run`](../cauldron-file.md#dev-container-settings), even when Cauldron inferred the image from the source files. Preview excludes lifecycle hooks and commands with an unknown source.
- **Run Task…** lets you choose a VS Code task.
- **Open Terminal** opens a shell in the dev environment. Run the server command, such as `npm start` for an environment with a `start` script.

Preview reconnects automatically when the same port reopens. For a published port such as `8000:3000` in `dev.ports`, Preview checks for a TCP listener on port `3000` in the development container or a container sharing its network stack. If the port changes, choose the new number in **Open Ports**.

## Connect services and inspect traffic

The Git server in the [Gitea example](compose.md#run-gitea-with-postgresql) reaches PostgreSQL by its service name, `db`. In Gitea setup, choose PostgreSQL and use `db:5432` as the database host.

Cauldron's private network, [Gossamer](../how-it-works/network.md#gossamer), connects the two services without publishing `5432` or starting the bridge. If you change a published port, keep the internal address in the app's settings. [Access between environments](../networking.md#network-isolation-between-environments) has separate rules.

In **Containers**, select **Live Network**. Point to a connection to see data sent and received per second, or to a container to see its processes.

## Reach the internet or a private address

With the bridge off, tools such as npm and pip can ask the browser to download packages for them. The web proxy that handles these requests is called [Scry](../networking.md#scry). Some sites refuse requests from a web page. Use the bridge for direct connections such as SSH or an app's own HTTPS requests.

For a service running on your computer, use `host.docker.internal` and the service's port from inside the container. Access to the computer's loopback address requires the bridge option `--allow 127.0.0.1`. For a service running in Cauldron, use its [internal address](#connect-services-and-inspect-traffic) instead.

The **cauldron-bridge** tab lists failed destinations under **Not reached**. To review a private address, open **Cauldron Settings** > **Bridge** > **Outbound access** and enter the address in **Private IPv4**.

Review the displayed `--allow` option before using it. It applies to all containers using the bridge and can grant access to other ports at that address. Restarting interrupts connections through the bridge. Finish active transfers first, then add the option to the startup command for the [bridge](../../bridge/README.md#run-cauldron-bridge) or [page server](../../server/README.md#cauldron-bridge-connection) and restart it. Retry the connection from the container.

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
