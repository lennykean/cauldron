# Editor and terminals

[Documentation](../README.md) / [How Cauldron works](README.md)

Cauldron runs the VS Code interface in the browser and connects it directly to the [container engine](engine.md). The engine reads and writes files for Explorer and starts shells for the terminal panel. There's no VS Code server to install in each image.

Opening an environment sets the default container for both Explorer and new terminals. You can then open a shell in another container without changing what Explorer shows. This is useful when you want to inspect a database while keeping your application code open.

## Terminal locations

The terminal tab identifies the container. For example, an environment called `shop` has a development container called `shop-dev`. Here's how opening a terminal there differs from opening one outside an environment.

| Where you opened the terminal | Where your commands run |
| --- | --- |
| In the `shop` environment | In `shop-dev`, the environment's development container. The shell starts in `/workspaces/shop`. |
| In Cauldron with no environment open | In a container that comes with Cauldron. The shell usually starts in `/root`, also called Cauldron Home. |

If you opened a volume in Explorer, a new [bundled terminal](../quick-start.md) may start there instead. You can always use `~` to refer to the current user's home directory. In the bundled terminal that's Cauldron Home. In an environment it belongs to the user inside the development container.

The arrow beside **New Terminal** (+) lets you choose another running container. **Show All Containers** changes only the list in the editor. It leaves your shell in its current container, so `docker ps` there can still show just one environment's containers. The [bundled terminal](../quick-start.md#open-a-terminal) can list them across environments.

## Web tabs

Opening the same site in two tabs gives you two views of the same running containers. One tab runs the [container engine](engine.md), the part of Cauldron that starts and manages containers. The other tab sends it requests.

If you close or reload the tab running the engine, programs stop in both tabs. Another tab can start the engine again, but it needs a saved copy of each program's state to pick up where it left off. That copy is called a checkpoint.

To make a checkpoint, save your work in every tab, choose [Suspend](../using/saving.md#suspending-and-resuming) and wait for **Suspended**. This also gives Cauldron time to finish writing files after a command returns. If suspension fails, keep the tab open. Without a usable checkpoint, programs have to restart from saved files.

## Browser extension

The [browser extension](../installation/extension.md) allows the engine to run in the background as long as the browser is open. You can close the editor and leave a database running. Quitting the browser stops the containers.

Select **Open Editor** in the side panel to return. The bundled terminal and regular environment shells can reconnect while the same engine and containers are running. Shells you opened in other containers from the terminal menu can end when the tab closes, so finish those jobs first.

The extension stores its own environments. If you started on the website, return to the original address and browser profile to find your files. See [Moving work between installations](../using/saving.md#moving-work-between-installations) before transferring environments with a backup.

## VS Code extension host

A VS Code extension adds a feature to the editor, such as support for a programming language. You can use these extensions on the website as well as in the browser extension.

The editor runs their code separately from its interface, in a browser worker called the extension host. It provides its own Node.js runtime. That's why an extension can use Node.js even if typing `node` in your terminal gives you `command not found`.

The extension host can use tools in a container or run them in another worker. Cauldron runs the [Python and Go language servers](../../extension/languages/README.md) in the container with the environment's tools and packages. The built-in [TypeScript extension](../../extension/node-worker/README.md) runs its server in a browser worker and gives it access to files in the active container.

---

Try the [editor example](../using/editor.md#running-a-file) or continue to [Images and containers](engine.md).

[Engine ownership across tabs](../../editor/README.md#engine-ownership-across-tabs) · [Node.js runtime for VS Code extensions](../../node/README.md)
