# Networking, published ports and Preview

[Documentation](../README.md) / [Using Cauldron](README.md)

For a web app, select its linked port in **Containers** to [open Preview](#open-preview). To use a desktop client, [connect the bridge](../installation/bridge.md) and [check the outside port](#check-the-outside-port). For connections [between services](#connect-services-and-inspect-traffic), use the service name and the port inside the container.

## Publish a port

If you already [started nginx](containers.md#pull-and-run-an-image), go to [Open Preview](#open-preview). Otherwise, use the [Chrome extension](../installation/extension.md#open-the-editor) or a [full local build](../installation/README.md#from-a-source-checkout) to pull `nginx:alpine` from Docker Hub. With port `8080` free, run this in Cauldron's terminal.

```sh
cauldron run -d -p 8080:80 nginx:alpine
```

In the **Containers** sidebar, select **Show All Containers**. Hover over `8080` under **Ports** on the nginx row to check the mapping. The outside number comes first in `8080:80`. Nginx listens on `80` inside the container. A connected bridge automatically binds `localhost:8080` on your computer if available.

In the **Run** form, enter the same numbers in **Port outside** and **Port in the container**. Leave the outside field blank to let Cauldron choose a free port.

To change ports on a standalone container, choose **More** > **Variables and Ports…** when available. Finish any running jobs before you select **Apply and Restart**. For a [Compose](compose.md) service, edit `ports` in the Compose file and apply the change.

## Open Preview

Select the linked number under **Ports**. For nginx, select `8080` to open its welcome page. For [Gitea](compose.md#run-gitea-with-postgresql), select the number on the `gitea` row, usually `3000`.

| Installation | Preview connection |
| --- | --- |
| Full build on the [local page server](../../server/README.md) | A separate preview address for each port works even with the bridge off. |
| Static site, including a locally served Pages archive, or [Chrome extension](../installation/extension.md) | The bridge must be connected and have the TCP port open on your computer for this container. |

Use **Open Ports** beside the address to switch ports. Select the container name to see its logs. When the bridge opens the example port, **Open localhost:8080** opens the app in a browser tab. With the local page server, **Open in Browser** can also open the preview address.

### Check the outside port

Open **Cauldron Settings** > **Bridge** > **Inbound access**. Find your container and check its `localhost` address and status. **Open Bridge** takes you to the **cauldron-bridge** tab, which lists only published ports.

For automatic forwards, both the **Ports** column and **Inbound access** hide outside numbers from `32768` up and forwards to known debugger ports in the container. Preview's **Open Ports** includes these TCP mappings. A hidden port can still be open on your computer.

To check any TCP mapping, run this in the [bundled terminal](../quick-start.md#open-a-terminal).

```sh
cauldron bridge-status --format json
```

The result is a list with one object. In its [`ports` list](../docker-api.md#bridge-status-and-port-forwarding), match `container` to the ID prefix from `docker ps` and `port` to the port inside the container. Several outside ports can lead to that same port. Choose the entry whose `hostPort` matches the outside number you want. Check `onThisPc` for that entry.

- `open` — The bridge has opened the port on your computer.
- `inUse` — Another program has the port. Cauldron retries automatically.
- `off` — The bridge has not opened this port. If **Connection** shows **Connected**, the operating system may have denied this port. Otherwise, [connect the bridge](../installation/bridge.md#start-and-verify-the-connection).

For a published port, check the same object's `refused` list. Find the entry with the same `container`, `protocol` set to `tcp` and `port` equal to the **outside** number (`hostPort`). The reason `portInUse` covers both a busy port and a system refusal. Read `message` to tell which happened.

### Check a failed connection

- **cauldron-bridge required** — Connecting the bridge allows apps on your computer to reach open ports across this engine. Select **Allow Mac apps…** or **Allow PC apps…** and [start the bridge](../installation/bridge.md#start-and-verify-the-connection).
- **Port unavailable** — [Check the outside port](#check-the-outside-port). If the system denies a published port or another program uses it, choose another [outside number](#publish-a-port).
- **Preview works but the desktop app cannot connect** — If the outside port is open, check the server's listening address in the container. A server listening only on `127.0.0.1` can answer a full local Preview but cannot accept a bridge connection through a published port.
- **No response from the app** — Check **Logs** and confirm that the server listens on the mapped container port. If it stopped in a running dev environment, [restart the app](#restart-an-app-from-preview).

When finished with the nginx example, select **Stop** on its row.

## Forward a port on a running container

In a [dev environment](environments.md), Cauldron automatically forwards TCP ports while programs listen on them. The outside number can change if another container already uses it.

If a forward is missing from **Inbound access**, [check the outside port](#check-the-outside-port) before adding a request.

To connect a desktop database client to `db` in the [Gitea example](compose.md#run-gitea-with-postgresql), add a forward. This leaves the Compose file unchanged.

1. Open **Cauldron Settings** > **Bridge** > **Inbound access**.
2. Choose the PostgreSQL container under **Container**. Enter `5432` in **TCP port** and select **Forward port**.
3. Once the bridge connects and the service listens, enter the listed `localhost` address and port in your database client.

A saved forward survives restarts. **Inactive** can mean the bridge is off or the service is not listening. **Unsaved** means the request could still be active despite a failed save. Select **Remove forward** to cancel a request, even while inactive. The engine stores up to 100 requests. If you see **Forward limit reached**, remove an unused request before adding another.

Ports marked **Automatic** follow the program. Ports marked **Published** come from the container configuration.

## Restart an app from Preview

If your server stops while the project's dev environment keeps running, Preview can show **No server listening on port 3000**. In a trusted workspace with just the project folder open, you can restart the server from Preview.

- **Run Startup Task**, when available, reruns the single command configured in [`dev.run`](../cauldron-file.md#dev-container-settings), even when Cauldron inferred the image from the project files. Preview excludes lifecycle hooks and commands with an unknown source.
- **Run Task…** lets you choose a VS Code task.
- **Open Terminal** opens a shell in the dev environment. Run the server command, such as `npm start` for a project with a `start` script.

Preview reconnects automatically when the same port reopens. For a published port such as `8000:3000` in `dev.ports`, Preview checks for a TCP listener on port `3000` in the dev environment or a container sharing its network stack. If the port changes, choose the new number in **Open Ports**.

## Connect services and inspect traffic

In [Gitea setup](compose.md#run-gitea-with-postgresql), choose PostgreSQL and use `db:5432` as the database host. Both services share a Compose network, so [Gossamer](../how-it-works/network.md#gossamer) can connect them without publishing `5432` or starting a bridge. If you change a published port, keep the internal address in the app's settings. Access [between projects](../networking.md#network-isolation-between-projects) is separate.

In **Containers**, select **Live Network**. Point to a connection to see data sent and received per second, or to a container to see its processes.

## Reach the internet or a private address

[Scry](../networking.md#scry) handles web requests for supported tools, including npm and pip, while the bridge is off. On a web page, sites can refuse requests from the browser. Use the bridge for direct connections such as SSH or an app's own HTTPS requests.

For a service running on your computer, use `host.docker.internal` and the service's port from inside the container. Access to the computer's loopback address requires the bridge option `--allow 127.0.0.1`. For a service running in Cauldron, use its [internal address](#connect-services-and-inspect-traffic) instead.

The **cauldron-bridge** tab lists failed destinations under **Not reached**. To review a private address, open **Cauldron Settings** > **Bridge** > **Outbound access** and enter the address in **Private IPv4**.

Review the displayed `--allow` option before using it. It applies to all containers using the bridge and can grant access to other ports at that address. Restarting interrupts connections through the bridge. Finish active transfers first, then add the option to the startup command for the [bridge](../../bridge/README.md#run-cauldron-bridge) or [page server](../../server/README.md#cauldron-bridge-connection) and restart it. Retry the connection from the container.

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
