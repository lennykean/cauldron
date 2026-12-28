# Editor and terminals

[Documentation](../README.md) / [How Cauldron works](README.md)

The editor and a new project terminal share a folder. When you save `sum.js` in the [Node.js project `shop`](README.md#running-node-sumjs), you can run `node sum.js` from the project shell without copying the file.

Chrome runs VS Code's web front end. Its container tools ask Cauldron's [engine](engine.md) to read and write files, open shells and carry terminal input and output. This direct connection lets you work in a container without installing a VS Code server in it.

## Terminal locations

The terminal panel shows a shell running inside a container. The workspace determines which container a new terminal uses by default.

| Workspace | Where the shell starts | What `docker ps` lists by default |
| --- | --- | --- |
| Cauldron, with no project open | In the bundled terminal container, usually at `/root` | Running containers across projects. Look for `cauldron/terminal` in the `IMAGE` column. |
| The Node.js project `shop` | In `shop-dev` at `/workspaces/shop` | Running containers in `shop` |

In the [bundled terminal](../quick-start.md), opening a volume in Explorer can change the starting folder for a new shell. Run `pwd` to check. The path `~/notes.txt` still refers to `/root/notes.txt` in Cauldron Home. In a project shell, `~` means the home folder of the user in that container.

In `shop`, **New Terminal** opens another shell in the project folder. For a project with several services, use the arrow beside the plus sign to open a shell in a different running container. The terminal tab names the container. **Explorer** stays in the development environment.

## Web tabs

Tabs at the same Cauldron site in the same browser profile share one engine. One tab runs it and the others connect to it. Closing or reloading the tab that runs the engine interrupts programs across the connected tabs. Another tab can start the engine again from saved state.

Before closing or reloading, save work in every tab. The shell prompt can return before a command's changes reach browser storage. To preserve recent changes or running jobs, [suspend all containers](../using/saving.md#suspending-and-resuming) and wait for **Suspended**. If the checkpoint fails, keep the tab open.

When you return, **Resume** can continue programs from a matching checkpoint. Without one, programs have to restart from saved files.

## Chrome extension

The [Chrome extension](../installation/extension.md) runs its engine in a background page. When you close the editor tab, the containers keep running. Quitting Chrome stops them.

Before closing the tab, finish any jobs in shells you opened in other containers from the terminal menu. Those shells can end when the tab closes. The bundled terminal and a regular project shell can reconnect while the same engine and containers are running. Select **Open Editor** in the side panel to return.

The extension has its own storage. To find your site's projects and Cauldron Home, reopen the original address, including its port, in the same browser profile.

When [moving projects to the extension](../using/saving.md#moving-work-between-installations), keep the original site data and copy any Home files you need separately. Protected Home files require a local browser key that the backup leaves out.

Restoring a backup replaces the destination's local data. Back up any work you need to keep in the extension first. Then [download a backup](../using/saving.md#downloading-a-backup) from the original site and [restore it in the extension](../using/saving.md#restoring-a-backup).

## VS Code extension host

[Extensions installed in VS Code](../using/editor.md#installing-vs-code-extensions) add tools to the workbench. Chrome's JavaScript engine runs their code in a browser worker, separate from the editor interface. This **extension host** provides its own Node.js runtime. When an extension reads a file or starts a tool, the request goes through the project container.

The [Chrome extension](#chrome-extension) and the web page both provide this runtime. An installed extension can use Node.js even when a project image has no `node` command.

When you type [`node sum.js`](programs.md) in the `shop-dev` terminal, the CPU emulator runs the image's `node` executable just as it runs the shell.

---

[Run a file in the editor](../using/editor.md#running-a-file) or continue to [Images and containers](engine.md).

[Engine ownership across tabs](../../editor/README.md#engine-ownership-across-tabs) · [Node.js runtime for VS Code extensions](../../node/README.md)
