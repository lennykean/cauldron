# Saving work and restoring a backup

[Documentation](../README.md) / [Using Cauldron](README.md)

Cauldron stores your environments in the browser. If you used **Open Folder**, the editor works on a copy of the folder you chose, so saving a file updates that copy rather than the folder on your computer.

| What you want to do | Use |
| --- | --- |
| Copy edited files or a folder back to your computer | [Download files and folders](#downloading-files-and-folders) |
| Pause running containers and pick up where you left off in this installation | [Suspend and Resume](#suspending-and-resuming) |
| Back up everything or move environments to another browser or installation | [Backup and restore](#downloading-a-backup) |
| Check what survives a stop, rebuild or removal | [Where files are saved](#where-files-are-saved) |

Resolve any save errors before closing the tab.

## Where files are saved

Return to the original site in the same browser profile. The address must use the same protocol, host and port. For work started in the [browser extension](../installation/extension.md), choose **Open Editor** from its side panel. Installing the extension leaves the website's environments and Home in their original storage.

If the environment list looks empty after switching installations, open the original one and check **Containers**. For the [quick start](../quick-start.md) note, open [Cauldron Home in Explorer](environments.md#choosing-a-folder-in-explorer) and look for `notes.txt`.

What survives a stop or rebuild depends on where you put the file.

| Where you save | What happens to the file |
| --- | --- |
| In the source folder of a [dev environment](environments.md), such as `/workspaces/shop` | The environment volume keeps the file across a rebuild. With **Open Folder**, you edit a copy. Download your [edited files](#downloading-files-and-folders) to keep them on your computer. |
| In a [named volume](containers.md) | The file stays when you remove just the container. Removing the volume deletes the file. |
| Under `/root` in Cauldron's bundled terminal | The file stays in [Cauldron Home](settings.md) for the next terminal. |
| Outside a mount in a container | The writable layer survives a stop and start. Removing the container deletes it. With **Replace** in [Duplicate…](containers.md#duplicate-or-replace-a-container), the file stays in the renamed original. |
| In a `tmpfs` mount | The file disappears when the container stops. |

Before stopping a container, download any [files you need](#downloading-files-and-folders) from `tmpfs` mounts or copy them to a [named volume](containers.md#run-a-container-and-keep-a-file). With **Remove on exit**, also copy files from the writable layer and any anonymous volumes (volumes created without a name).

Cauldron lists temporary mounts in two places. Check both before stopping a container.

- In **Configuration** > **Volumes**, look for **In memory**.
- Even if **Volumes** says **None**, open **Configuration** > **Details** > **Show JSON**. Look for `Tmpfs` inside `HostConfig`. Paths in `HostConfig.Tmpfs` are temporary too. These include `/scratch` for `--tmpfs /scratch` and paths set by a Compose service's `tmpfs` option.

For a dev environment, **Remove Containers Only** keeps source files and named data volumes. **Remove** deletes both. Either choice discards writable layers and can delete anonymous volumes that no other container uses. This also applies to containers you started from the environment terminal. Download important [files and folders](#downloading-files-and-folders) before using either [removal option](compose.md#stop-or-remove-services).

Clearing site data, removing the extension or ending a private session can erase saved files. Low disk space can also cause the browser to delete site data. Bookmarking the page when prompted can help the browser grant persistent storage. Before removing the extension or clearing site data, download a [backup](#downloading-a-backup) and copy important [Home files](#downloading-files-and-folders) separately.

## Downloading files and folders

Save your edits first. Explorer downloads the saved contents. For an imported environment, choose a new destination so you can compare your edits with the originals.

1. Find the item in **Explorer**. If it isn't there, switch to **Cauldron** and choose [Open Volume or Container…](environments.md#choosing-a-folder-in-explorer) at the top of Explorer. Select the environment, volume or container. For `~/notes.txt`, choose `~` (**Cauldron Home**).
2. Right-click the file or folder and select **Download...**.
   - **One file.** For files up to 32 MiB, choose where to save if prompted and check the browser's downloads. For larger files, choose an empty destination folder when prompted.
   - **A folder.** Choose an empty parent folder on your computer and allow writes if prompted. Downloading `src` creates `src` inside that folder, with its files and subfolders. Existing files with matching names can be overwritten.
3. Wait for copying to finish. Before stopping or removing anything, open the copy on your computer. Check your latest edit and important files in subfolders. Keep private files from Home in a safe location.

Explorer copies folders directly, without creating an archive. Unreadable files may be missing. Linux permissions and symbolic links may be lost.

If your browser doesn't offer a folder picker, you can download individual files or pack a folder into a single archive. Keep each download to 32 MiB or less.

For example, suppose you have a folder called `groceries` in Cauldron Home. To pack it into `groceries.tar`, run these two commands together in the [bundled terminal](../quick-start.md#open-a-terminal). Substitute your folder's name in both places and use an unused name for the archive.

```sh
(set -C && tar -cf - -C ~ groceries > ~/groceries.tar)
echo $?
```

If the second command prints anything other than `0` or you see an error, the archive may be incomplete. Keep the original, fix the error and retry with a new name. On success, download `groceries.tar` from `~` as a file. Open it on your computer and check the expected files, including those in subfolders, before relying on it.

## Suspending and resuming

Use **Suspend** before closing Cauldron if you want your programs to continue where they left off. It pauses all containers and saves a checkpoint on this installation.

On the website, closing or reloading the tab that runs Cauldron interrupts programs in all connected tabs. The extension can keep containers running after its editor closes, though closing a tab can end a shell opened there. Quitting the browser ends running sessions. Neither closing a tab nor quitting guarantees a checkpoint. Even a completed command can have [pending disk writes](../machine.md#file-storage-and-write-durability).

1. Save changes in every [editor](editor.md). Choose **Suspend** in the gear menu or the extension's side panel.
2. Wait for **Suspended** before closing or reloading. If the checkpoint fails, keep Cauldron open. Let busy commands finish, check available space and try again. A running WebAssembly command such as the bundled `cauldron` can prevent a checkpoint. If asked to close an environment editor, save its files first.
3. On return, if you explicitly stopped Cauldron, choose **Start**. If you see **Suspended**, read any message before choosing **Resume**. A matching checkpoint lets programs continue. Either warning below means that shell state and running commands will be lost.

   - “Resume restarts programs from saved files.” The previous session is unavailable.
   - “Resume restarts programs with newer files.” Cauldron keeps your newer files.

4. Wait for **Resuming** to close while the editors reconnect. If “Editor connection failed.” appears, keep the unsaved tabs open and run **Developer: Restart Extension Host** from the Command Palette.

Review and save any recovered drafts. If programs restarted from files, check which services started and rerun any commands you still need. See [Files and running state](../how-it-works/files.md) for the difference.

### Automatic checkpoints

Open **Cauldron Settings** > **Storage and startup**. Both options are off by default.

- Turn on **Automatic checkpoints** to save the session periodically while you work. Set **Every** to 1 through 60 minutes. The initial interval is 5 minutes. A busy engine can skip a checkpoint. Work since the last successful checkpoint can be lost.
- **Resume on startup** resumes a matching checkpoint when you reopen the site or start the browser with the extension. If programs must restart from files, Cauldron waits for you to select **Resume**.

## Moving work between installations

You can move your environments between the website and extension or to another site or browser profile. A backup transfers all the environments together. **Restoring replaces all environments at the destination.** To move a few files into an existing environment, download the [individual files](#downloading-files-and-folders) instead.

Keep the original installation and its browser data. A password alone cannot recover [saved logins, variables or protected files](../logins.md#local-credential-protection) at the destination.

1. In the original installation, download your [personal files](#downloading-files-and-folders) from Cauldron Home and check the copies on your computer. Make sure you can sign in to your services independently.
2. Download a [backup](#downloading-a-backup) from the original installation. If the destination already contains work, copy its personal files and make a separate backup there too.
3. Restore the [original backup](#restoring-a-backup) in the destination editor. Open an environment you know and compare a saved file with the original. Sign in again, add any [variables](settings.md#adding-a-variable) you need and copy your personal files back into [Cauldron Home](settings.md#binding-a-file-or-folder).

## Downloading a backup

A backup gives you a single archive of your environments, containers, volumes, Cauldron Home, VS Code settings, startup and checkpoint preferences, and agent preferences. You choose how much image data to include. The running session, Suspend checkpoints and the browser key for saved logins stay behind.

A website backup can include private data from other apps on the same site. Apps share storage if their addresses have the same protocol, host and port, even at different paths. Use a site dedicated to Cauldron.

Keep the archive private. Anyone with the file can read ordinary files and any credentials they contain.

Copy important [files from Cauldron Home](#downloading-files-and-folders) separately. Saved logins and variables need the original browser key, even with a password or passkey. Protected Home files depend on the same key. If the key is missing, Cauldron can discard the restored copy of protected Home on first access. Keep the original site data or extension and any [unlock method](../logins.md#local-credential-protection) you use.

### Opening the backup page

**Opening this page stops all containers.** Use these steps for both backup and restore. If an editor fails to start, follow the [recovery instructions](#recovering-files) first.

1. Save changes in every tab. Check **Volumes** and **Show JSON** for [`tmpfs` mounts](#where-files-are-saved). Download the [files you need](#downloading-files-and-folders) from those mounts or copy them to a named volume. For **Remove on exit** containers, include files in writable layers and anonymous volumes. Finish running jobs.
2. On the website, closing the tab that runs the engine can interrupt writes in any tab, even after a shell prompt returns. Before closing other tabs, choose [Suspend](#suspending-and-resuming) and wait for **Suspended**. If a failed editor blocks **Suspend**, follow the [recovery steps](#recovering-files). For other errors, keep the tabs open, resolve the error and retry.
3. Close all but one Cauldron tab. Reopen the editor if needed. If you see **Suspended**, read any warning and choose **Resume** to reach settings. Check that your latest changes are present.
4. Open **Cauldron Settings** > **Storage and startup** > **Backup and restore…**. Select **Stop and Continue**.

### Downloading the archive

Before choosing **Download backup**, decide whether the destination will be able to fetch images.

- **Compact backup.** Leave **Include full container images** unchecked. Cauldron keeps built-in images and layers it identifies as local or private. To save space, it can omit layers it expects to download again without signing in.
- **Full backup.** Check **Include full container images** if you plan to restore offline, a registry might stop serving an image, or downloads might need a login. If Cauldron reports a missing or damaged layer, pull or rebuild the affected image and retry the backup.

Choose **Download backup** and keep the page open until the download finishes. Check your browser's downloads for `cauldron-YYYY-MM-DD.tar.gz`. Select **Back to Cauldron**, then **Resume** or **Start** if prompted.

If Cauldron can't back up startup settings or agent preferences, reopen Cauldron and retry. If the error persists, download important [files and folders](#downloading-files-and-folders) separately before considering a restore. Restoring an earlier backup replaces local data.

## Restoring a backup

**Restoring on the website can erase saved data from other apps on the same site.** Use a site dedicated to Cauldron. Apps at different paths on the same site share [browser storage](../saving.md#backup-and-restore).

**Replace local data** replaces the entire Cauldron disk and VS Code settings and deletes local Suspend checkpoints. If the archive includes startup settings and agent preferences, those replace the destination's preferences too. Copy your [personal files](#downloading-files-and-folders) from Cauldron Home and make a [backup](#downloading-a-backup) of the destination before replacing it. Allow space for the uncompressed backup alongside the existing data. If the backup comes from [another installation](#moving-work-between-installations), the restored copy of protected Home can be lost without the original browser key.

1. At the destination, follow the instructions for the [backup page](#opening-the-backup-page) to save your work, suspend before closing other website tabs and stop all containers.
2. Select **Choose backup…** and open the archive. Check its date, size and any message about image layers to download. If you need an offline restore and the archive requires downloads, select **Cancel** and make a full backup at the source. Cancelling leaves the destination intact.
3. To proceed, select **Replace local data** and wait for Cauldron to reopen.
4. Select **Resume** or **Start** if prompted. Cauldron starts recovering omitted image layers in the background. On the hosted site, connect the [bridge](../installation/bridge.md) for registry access. If a download fails, reconnect to the internet, then reopen Cauldron or pull the affected image again.
5. Open an environment, check a saved file and start a service that uses a restored image before discarding your original copy.

If another editor is open, save any changes elsewhere before closing it, then select **Check backup** when offered. If replacement was interrupted, return to Cauldron and select **Continue Restore** or **Retry recovery**. Keep the site's data in place until recovery finishes.

## Recovering files

- If the browser deleted Cauldron's data, keep the tab open. Choose **Save Again** if offered. Check which open volumes and containers Cauldron could save. Download important [files and folders](#downloading-files-and-folders) before closing the tab.
- If Cauldron finds [older container drafts](../saving.md#recover-drafts-from-older-containers), select **Download drafts**. In `cauldron-drafts.tar`, use `index.json` to match each draft to its original file before copying changes back. A file named `cauldron-drafts-partial.tar` contains only the drafts Cauldron could read.
- If one editor fails to start, make a [backup](#opening-the-backup-page) from a working tab. If the failed tab blocks **Suspend**, you may see “Editor backups unavailable.” Save and download important [files and folders](#downloading-files-and-folders) from every working tab first. If the failed tab runs the engine, closing it can interrupt pending writes in every tab. Close only the failed tab, then retry **Suspend** from a working tab. Wait for **Suspended** before closing any others.
- If no editor works, close all other Cauldron tabs, even suspended ones. Choose **Backup and restore…** beside **Try Again**. This stops all containers. Reload the backup page if prompted. Choose **Download backup** before replacing anything.
- If a container fails to start because of damaged files, make a [backup](#downloading-a-backup) first. In **Containers**, choose **Repair and Start** on the affected row when offered. Cauldron recovers what remains readable. It keeps a damaged volume under another name and repairs a container's own files in place. Review **Repaired** on the volume or under **Configuration** on the container. Recover missing or incomplete files from another copy.

### Restoring an empty file

If a custom editor replaces a nonempty file with an empty one, Cauldron can warn you. The warning offers **Restore** only if Cauldron kept a copy just before that save. Unsaved edits block restoration. Save a separate copy of those edits first.

If **Restore** is missing, select the file in Explorer and open **Timeline**. Compare any earlier copies. To restore one, right-click it and choose **Restore Contents**.

## Checking free space

Open **Cauldron Settings** > **Storage and startup** > **Manage storage**. In **Space**, review selected items before removing anything. **Unused, can't be restored** can include the only copy of an environment's data. See [resource limits](settings.md) and [troubleshooting](../troubleshooting.md).

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
