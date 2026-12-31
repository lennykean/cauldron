# Files and running state

[Documentation](../README.md) / [How Cauldron works](README.md)

Cauldron keeps source files, container changes and running programs separately. A rebuild replaces the development container while keeping the environment's files. A browser restart can leave those files intact even when the programs that were using them have stopped.

## Saving a source file

Consider an environment named `shop`. Cauldron keeps its files in a volume in browser storage. It mounts that volume at `/workspaces/shop` inside the development container, `shop-dev`.

While you edit `message.txt`, the editor holds an unsaved draft. A command in `shop-dev` still reads the previous version. The editor may keep a recovery copy of the draft, but programs in the container can't read that copy.

When you save, the editor writes to `/workspaces/shop/message.txt` through the engine. [Baba Yaga](kernel.md), Cauldron's Linux compatibility layer, follows the mount to the environment volume. For this save, the editor waits for the write to reach browser storage before reporting success. A shell command can return before its writes reach storage.

**Open Folder** imports a copy into that volume. Editing it leaves the folder on your computer unchanged. Download the [edited files](../using/saving.md#downloading-files-and-folders) to bring changes back to your computer, or push commits if you cloned a repository.

## Replacing a container

A container starts with read-only files from its [image](engine.md). If you change one of those files, Cauldron records the difference in a writable layer that belongs to that container alone.

| What you do | What happens to your changes |
| --- | --- |
| Stop and start the container | The same container keeps its writable layer. Temporary mounts lose their contents when it stops. |
| Rebuild the development container | The replacement gets a fresh writable layer. Your environment volume still contains `message.txt`. |
| Remove the container, including with **Remove on exit** | Its writable layer disappears. Files in a named volume remain until you delete the volume. |

A volume can also hold a database. In the [Gitea example](../using/compose.md#run-gitea-with-postgresql), PostgreSQL writes to `db_data`, while Gitea writes to `git_data`. Removing just the service containers leaves those named volumes available. Deleting a volume deletes its data.

In the [bundled terminal](workspace.md) (`cauldron/terminal`), `~/notes.txt` belongs to Cauldron Home. The next bundled terminal mounts the same Home at `/root`. A development container has its own home directory unless you add a [bind mount](../using/settings.md#binding-a-file-or-folder) for files from Cauldron Home.

## Closing the editor

On the website, one tab runs the engine for all connected tabs. Closing or reloading that tab interrupts programs across them. The extension allows the engine to run in the background as long as the browser is open. A shell attached to an editor tab can still end when you close that tab. Quitting the browser ends both kinds of session.

The website and the extension keep [separate files](../using/saving.md#where-files-are-saved) in each browser profile. Changing the site address, even just its port, can leave you looking at an empty environment list. Return to the original address and profile to see your saved files.

A checkpoint records the state of running programs as well as the files they depend on. To create one, save your files, choose [Suspend](../using/saving.md#suspending-and-resuming) and wait for **Suspended**. On return, Cauldron checks the checkpoint before it runs your programs. If the checkpoint no longer matches the files, **Resume** offers to restart programs using the current files. A recovered draft still needs saving.

A downloaded backup lets you move environments to [another installation](../using/saving.md#moving-work-between-installations); see that guide for what stays behind and how to copy personal files. Clearing site data can erase saved files, the browser key and local checkpoints.

---

Try rebuilding the [example container](../using/environments.md#rebuilding-a-development-container) or making a [backup](../using/saving.md). Continue with [Gossamer and external access](network.md) to follow a connection between services.

For implementation details, see [mounts](../file-systems.md#mounts) and the [backup format](../saving.md#backup-and-restore).
