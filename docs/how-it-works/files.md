# Files and running state

Replacing a Linux container discards changes stored only in that container. In a development environment, Cauldron keeps the project's source files in a **volume**, a folder the browser stores separately. The new container can use the same volume at a path called a **mount point**.

For example, in the [`shop` project](README.md), you can replace the container that runs Node.js and still run `node sum.js` in the new one.

## Saving `sum.js`

1. While you type, the editor holds a draft. A dot on the tab marks unsaved changes. The editor can keep local recovery copies of drafts. Until you save, Node reads the last saved version, if one exists.
2. **Save** writes `/workspaces/shop/sum.js` in `shop-dev`. [Baba Yaga](kernel.md), Cauldron's kernel, follows the mount at `/workspaces/shop` to the project volume. For this file, the editor waits for the write to reach browser storage before reporting success.
3. The project terminal starts in that folder. Run `node sum.js` and Node reads the same file. In the [first example](../using/editor.md#running-a-file), it prints `The sum is 6`.

**Open Folder** copies files from your computer into a project volume. Edits stay in that copy. The original folder stays as it was. A clone also lives in a project volume. Pushing a commit is a separate step.

## Replacing a container

The [image](engine.md) supplies programs and libraries in read-only layers. In `shop-dev`, these include Node.js. Two containers can read the same layers. If you change a file supplied by the image, Cauldron records the change in a **writable layer** private to that container. Other containers still see the original.

**Stop** ends the programs and clears temporary mounts. **Start** reuses the container and its writable layer. Removing the container, including with **Remove on exit**, discards that layer. A rebuild that replaces `shop-dev` gives it a fresh layer and mounts the existing project volume again. A tool you installed only in the old layer is gone. `sum.js` is still there.

A volume can also hold a database. In the [Gitea example](../using/compose.md#run-gitea-with-postgresql), PostgreSQL writes to `db_data`, while Gitea writes to `git_data`. Removing just the service containers leaves those named volumes available. Deleting a volume deletes its data.

In the [bundled terminal](workspace.md) (`cauldron/terminal`), `~/notes.txt` belongs to **Cauldron Home**. The next bundled terminal mounts the same Home at `/root`. A project container has its own home directory unless you [bind files from Cauldron Home](../using/settings.md#binding-a-file-or-folder).

## Closing the editor

On the website, one tab runs the engine for all connected tabs. Closing or reloading that tab interrupts programs across them. The Chrome extension runs its engine in the background while Chrome stays open. A shell attached to an editor tab can still end when you close that tab. Quitting the browser ends both kinds of session.

The website and the extension keep [separate files](../using/saving.md#where-files-are-saved) in each browser profile. Changing the site address, even just its port, can leave you looking at an empty project list. Return to the original address and profile to see your saved files.

A **checkpoint** adds the state of running programs. To continue them later, save your files, [suspend all containers](../using/saving.md#suspending-and-resuming) and wait for **Suspended**. On return, Cauldron checks the checkpoint before it runs your programs. If the checkpoint no longer matches the files, **Resume** offers to restart programs using the current files. A recovered draft still needs saving.

A downloaded **backup** lets you [move projects to another installation](../using/saving.md#moving-work-between-installations). It leaves out running sessions and the browser key needed to open saved logins and protected Home files. Keep separate copies of personal files before changing installations. Clearing site data can erase saved files, the key and local checkpoints.

[Rebuild the example container](../using/environments.md#rebuilding-a-development-container) or [save and back up your work](../using/saving.md). Continue with [Gossamer and external access](network.md) to follow a connection between services.

For implementation details, see [mounts](../file-systems.md#mounts) and the [backup format](../saving.md#backup-and-restore).
