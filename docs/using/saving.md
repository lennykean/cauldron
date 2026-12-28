# Saving work and restoring a backup

[Documentation](../README.md) / [Using Cauldron](README.md)

Use **Save** to write a file where your programs can read it. Resolve any save errors before closing the tab. To continue a running session later, [suspend it](#suspending-and-resuming). To keep a copy outside the browser, [download selected files](#downloading-files-and-folders) or [back up the installation](#downloading-a-backup).

## Where files are saved

Return to the original site in the same browser profile. The address must use the same protocol, host and port. For work started in the [Chrome extension](../installation/extension.md), choose **Open Editor** from its side panel. Installing the extension leaves the website's projects and Home in their original storage.

If the project list looks empty after switching installations, open the original one and check **Containers**. For the [quick start](../quick-start.md) note, open [Cauldron Home in Explorer](environments.md#choosing-a-folder-in-explorer) and look for `notes.txt`.

Check a container for temporary mounts in two places.

- In **Configuration** > **Volumes**, look for **In memory**.
- Even if **Volumes** says **None**, open **Configuration** > **Details** > **Show JSON**. Look for `Tmpfs` inside `HostConfig`. Paths in `HostConfig.Tmpfs` are temporary too. These include `/scratch` for `--tmpfs /scratch` and paths set by a Compose service's `tmpfs` option.

| Where you save | What happens to the file |
| --- | --- |
| In the project folder of a [dev environment](environments.md), such as `/workspaces/shop` | The project volume keeps the file across a rebuild. With **Open Folder**, you edit a copy. [Download your changes](#downloading-files-and-folders) to keep them on your computer. |
| In a [named volume](containers.md) | The file stays when you remove just the container. Removing the volume deletes the file. |
| Under `/root` in Cauldron's bundled terminal | The file stays in [Cauldron Home](settings.md) for the next terminal. |
| Outside a mount in a container | The writable layer survives a stop and start. Removing the container deletes it. With **Replace** in [**Duplicate…**](containers.md#duplicate-or-replace-a-container), the file stays in the renamed original. |
| In a `tmpfs` mount | The file disappears when the container stops. |

**Before stopping a container**, [download any files you need](#downloading-files-and-folders) from `tmpfs` mounts or copy them to a [named volume](containers.md#run-a-container-and-keep-a-file). With **Remove on exit**, also copy files from the writable layer and any anonymous volumes (volumes created without a name).

For a dev environment, **Remove Containers Only** keeps project files and named data volumes. **Remove** deletes both. Either choice discards writable layers and can delete anonymous volumes that no other container uses. This also applies to containers you started from the project terminal. [Download important files](#downloading-files-and-folders) before [removing a project](compose.md#stop-or-remove-services).

Clearing site data, removing the extension or ending a private session can erase saved files. Low disk space can also cause the browser to delete site data. Bookmarking the page when prompted can help the browser grant persistent storage. Before removing the extension or clearing site data, [download a backup](#downloading-a-backup) and [copy important Home files separately](#downloading-files-and-folders).

## Downloading files and folders

Save your edits first. Explorer downloads the saved contents. For an imported project, choose a new destination so you can compare your edits with the originals.

1. Find the item in **Explorer**. If it isn't there, switch to **Cauldron** and choose **Open Volume or Container…** at the top of Explorer. [Select the project, volume or container](environments.md#choosing-a-folder-in-explorer). For `~/notes.txt`, choose `~` (**Cauldron Home**).
2. Right-click the file or folder and select **Download...**.
   - **One file.** For files up to 32 MiB, choose where to save if prompted and check the browser's downloads. For larger files, choose an empty destination folder when prompted.
   - **A folder.** Choose an empty parent folder on your computer and allow writes if prompted. Downloading `src` creates `src` inside that folder, with its files and subfolders. Existing files with matching names can be overwritten.
3. Wait for copying to finish. **Before stopping or removing anything**, open the copy on your computer. Check your latest edit and important files in subfolders. Keep private files from Home in a safe location.

Explorer copies folders directly, without creating an archive. Unreadable files may be missing. Linux permissions and symbolic links may be lost.

If the folder picker is unavailable, download individual files or make a single archive. Keep each download, including an archive, to 32 MiB or less. To copy a folder such as `~/groceries` from Cauldron Home, use a fresh archive name and run these commands together in the [bundled terminal](../quick-start.md).

```sh
(set -C && tar -cf - -C ~ groceries > ~/groceries.tar)
echo $?
```

If the second command prints anything other than `0` or you see an error, the archive may be incomplete. Keep the original, fix the error and retry with a new name. On success, download `groceries.tar` from `~` as a file. Open it on your computer and check the expected files, including those in subfolders, before relying on it.

## Suspending and resuming

On the website, closing or reloading the tab that runs Cauldron interrupts programs in **all connected tabs**. The extension can keep containers running after its editor closes, though closing a tab can end a shell opened there. Quitting the browser ends running sessions. Closing a tab or quitting does not guarantee a checkpoint. Even a command that has finished can have [writes still waiting for disk](../machine.md#file-storage-and-write-durability).

1. Save changes in every [editor](editor.md). Choose **Suspend** in the gear menu or the extension's side panel. This pauses work across all containers and saves a local checkpoint.
2. Wait for **Suspended** before closing or reloading. If the checkpoint fails, keep Cauldron open. Let busy commands finish, check available space and try again. A running WebAssembly command such as the bundled `cauldron` can prevent a checkpoint. If asked to close a project editor, save its files first.
3. On return, if you explicitly stopped Cauldron, choose **Start**. If you see **Suspended**, read any message before choosing **Resume**. A matching checkpoint lets programs continue. Either warning below means that shell state and running commands will be lost.

   - “Resume restarts programs from saved files.” The previous session is unavailable.
   - “Resume restarts programs with newer files.” Cauldron keeps your newer files.

4. Wait for **Resuming** to close while the editors reconnect. If “Editor connection failed.” appears, keep the unsaved tabs open and run **Developer: Restart Extension Host** from the Command Palette.

Review and save any recovered drafts. If programs restarted from files, check which services started and rerun any commands you still need. See [Files and running state](../how-it-works/files.md) for the difference.

### Automatic checkpoints

Open **Cauldron Settings** > **Environment**. Both options are off by default.

- Turn on **Automatic checkpoints** to save the session periodically while you work. Set **Every** to 1 through 60 minutes. The initial interval is 5 minutes. A busy engine can skip a checkpoint. Work since the last successful checkpoint can be lost.
- **Resume on startup** resumes a matching checkpoint when you reopen the site or start the browser with the extension. If programs must restart from files, Cauldron waits for you to select **Resume**.

## Moving work between installations

A backup can move projects between the website and extension or to another site or browser profile. **Keep the original installation and its browser data.** A password alone cannot recover [saved logins, variables or protected files](../logins.md#local-credential-protection) at the destination.

1. In the original installation, [download personal files from Cauldron Home](#downloading-files-and-folders) and check the copies on your computer. Make sure you can sign in to your services independently.
2. [Download a backup](#downloading-a-backup) from the original installation. If the destination already contains work, copy its personal files and make a separate backup there too. **Restoring replaces all projects at the destination.**
3. [Restore the original backup](#restoring-a-backup) in the destination editor. Check a saved project file such as `sum.js` in `shop`. Sign in again, add any [variables](settings.md#adding-a-variable) you need and [copy your personal files back](settings.md#binding-a-file-or-folder).

## Downloading a backup

**A website backup can include private data from other apps on the same site.** Apps share storage if their addresses have the same protocol, host and port, even at different paths. Use a site dedicated to Cauldron.

The archive includes containers, volumes, images, Cauldron Home and VS Code settings. It leaves out Suspend checkpoints, startup and checkpoint settings, agent preferences and the browser key for saved logins. **Keep the archive private.** Ordinary files and any credentials in them are readable.

**[Copy important files from Cauldron Home separately](#downloading-files-and-folders).** Saved logins and variables need the original browser key, even with a password or passkey. Protected Home files depend on the same key. If the key is missing, Cauldron can discard the restored copy of protected Home on first access. Keep the original site data or extension and any [unlock method](../logins.md#local-credential-protection) you use.

### Opening the backup page

**Opening this page stops all containers.** Use these steps for both backup and restore. If an editor fails to start, [check which tab to use](#recovering-files).

1. Save changes in every tab. [Check both places for `tmpfs` mounts](#where-files-are-saved). [Download files you need](#downloading-files-and-folders) from those mounts or copy them to a named volume. For **Remove on exit** containers, include files in writable layers and anonymous volumes. Finish running jobs.
2. On the website, closing the tab that runs the engine can interrupt writes in any tab, even after a shell prompt returns. Before closing other tabs, [choose **Suspend**](#suspending-and-resuming) and wait for **Suspended**. If a [failed editor blocks Suspend](#recovering-files), follow the recovery steps below. For other errors, keep the tabs open, resolve the error and retry.
3. Close all but one Cauldron tab. Reopen the editor if needed. If you see **Suspended**, read any warning and choose **Resume** to reach settings. Check that your latest changes are present.
4. Open **Cauldron Settings** > **Environment** > **Backup and restore…**. Select **Stop and Continue**.

### Downloading the archive

Choose **Download backup**. Keep the page open until the download finishes. Check your browser's downloads for `cauldron-YYYY-MM-DD.tar.gz`. Select **Back to Cauldron**, then **Resume** or **Start** if prompted.

## Restoring a backup

**Restoring on the website can erase saved data from other apps on the same site.** Use a site dedicated to Cauldron. A separate path on a shared site still [shares browser storage](../saving.md#backup-and-restore).

**Replace local data** replaces the entire Cauldron disk and VS Code settings and deletes local Suspend checkpoints. [Copy personal files from Cauldron Home](#downloading-files-and-folders) and [back up the destination](#downloading-a-backup) before replacing it. Allow space for the uncompressed backup alongside the existing data. If you are [moving between installations](#moving-work-between-installations), the restored copy of protected Home can be lost without the original browser key.

1. At the destination, follow [Opening the backup page](#opening-the-backup-page) to save your work, suspend before closing other website tabs and stop all containers.
2. Select **Choose backup…** and open the archive. Check the date and size. Choose **Cancel** to leave local data in place.
3. To proceed, select **Replace local data** and wait for Cauldron to reopen.
4. Select **Resume** or **Start** if prompted. Open a project and check a saved file.

If another editor is open, save any changes elsewhere before closing it, then select **Check backup** when offered. If replacement was interrupted, return to Cauldron and select **Continue Restore** or **Retry recovery**. Keep the site's data in place until recovery finishes.

## Recovering files

- If the browser deleted Cauldron's data, **keep the tab open**. Choose **Save Again** if offered. Check which open volumes and containers Cauldron could save. [Copy important files elsewhere](#downloading-files-and-folders) before closing the tab.
- If Cauldron finds [older container drafts](../saving.md#recover-drafts-from-older-containers), select **Download drafts**. In `cauldron-drafts.tar`, use `index.json` to match each draft to its original file before copying changes back. A file named `cauldron-drafts-partial.tar` contains only the drafts Cauldron could read.
- If one editor fails to start, [back up from a working tab](#opening-the-backup-page). If the failed tab blocks **Suspend**, you may see “Editor backups unavailable.” Save and [download important files](#downloading-files-and-folders) from every working tab first. If the failed tab runs the engine, closing it can interrupt pending writes in every tab. Close only the failed tab, then retry **Suspend** from a working tab. Wait for **Suspended** before closing any others.
- If no editor works, close all other Cauldron tabs, even suspended ones. Choose **Backup and restore…** beside **Try Again**. This stops all containers. Reload the backup page if prompted. Choose **Download backup** before replacing anything.
- If a container fails to start because of damaged files, [back up your data](#downloading-a-backup) first. In **Containers**, choose **Repair and Start** on the affected row when offered. Cauldron recovers what remains readable. It keeps a damaged volume under another name and repairs a container's own files in place. Review **Repaired** on the volume or under **Configuration** on the container. Recover missing or incomplete files from another copy.

### Restoring an empty file

If a custom editor replaces a nonempty file with an empty one, Cauldron can warn you. The warning offers **Restore** only if Cauldron kept a copy just before that save. Unsaved edits block restoration. Save a separate copy of those edits first.

If **Restore** is missing, select the file in Explorer and open **Timeline**. Compare any earlier copies. To restore one, right-click it and choose **Restore Contents**.

## Checking free space

Open **Cauldron Settings** > **Environment** > **Manage storage**. In **Space**, review selected items before removing anything. **Unused, can’t be restored** can include the only copy of a project's data. See [resource limits](settings.md) and [troubleshooting](../troubleshooting.md).

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
