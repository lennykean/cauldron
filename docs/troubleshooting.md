# Troubleshooting Cauldron

[Documentation](README.md)

If work has disappeared, keep the affected tabs open. Check [which installation you opened](#projects-are-missing) before restoring a backup. If the browser cleared storage, [recover open files](#browser-storage-was-cleared) before closing a tab.

## No cached images

The **Images** list omits the bundled `cauldron/terminal` and `cauldron/tools` tags. Select **Open Terminal** under **Get started** or open [Cauldron's own terminal](automation/cli.md). The shell works without contacting a registry. Run `docker ps` and look for `cauldron/terminal` under `IMAGE` and `cauldron-terminal` under `NAMES`. The [quick start](quick-start.md) shows how to save and reopen a file.

## Image search or a pull fails

The static Pages site cannot pull from Docker Hub, even with the correct tag. This includes a locally served Pages archive. Use the [browser extension](installation/extension.md) and select **Open Editor** in its side panel, or run a [full local build](installation/README.md#from-a-source-checkout). The extension and sites on different ports have [separate storage](#projects-are-missing).

Under **Images**, select **Pull Image** or use **Pull Image…** beside the heading. Enter the name and tag, such as `alpine:3.20.5`, and select **Pull**. To correct a tag after a failed pull, select **Pull Another…**. **Try Again** repeats the same request. When the pull completes, [run the image](using/containers.md#pull-and-run-an-image).

## A container is missing from `docker ps`

Run `docker ps -a` to include stopped containers. In a project terminal, the list normally covers that project only. Open [Cauldron's own terminal](automation/cli.md) to check all projects, then [check the client and engine](automation/cli.md#choose-an-engine) if the container is still missing.

## Project startup fails

Open the project from **Containers** and read the error on the failed row. On Pages, check whether setup needs a [Docker Hub image](#image-search-or-a-pull-fails). For Git clones that need a proxy, use a [full local build](installation/README.md#from-a-source-checkout).

For a failed build, select **All Output** if available. If the error points to a file and line, correct the error, save the file and select **Try Again**. For an existing [container](using/containers.md), check **Logs** before selecting **Start Again**.

If a service says it needs `.env`, **Choose File…** copies a file into the project. Only supply values you want the project to use. If **Create from .env.example** leaves empty values, select **Open .env**, fill them in and save.

## Preview does not open the app

Check **Logs** for the port the app listens on. In **Containers**, check the published port for that service. For example, `8080:80` sends requests from port `8080` to a server listening on port `80` in the container.

| Message | What to do |
| --- | --- |
| No server listening on port `3000` | The dev environment is running. [Restart the app](using/networking.md#restart-an-app-from-preview) with **Run Task…** or **Open Terminal**. Preview reconnects when the port reopens. |
| Nothing at `localhost:8080` | Start the named container if it is stopped. Check the [published port](using/networking.md). For `8081:80`, open `localhost:8081` in Preview. |
| cauldron-bridge required | Select **Allow Mac apps…** or **Allow PC apps…**. [Install and start cauldron-bridge](installation/bridge.md) on your computer. Check for **Connected** under **Cauldron Settings** > **Bridge**. |
| Port unavailable | Select **Open Bridge**. For **Port in use**, choose a free host port. In a [Compose file](using/compose.md), change `8080:80` to `8081:80` if `8081` is free. Save work and finish jobs in the affected service before [applying the change](using/compose.md#change-a-running-project). |

Check [how Preview connects in your installation](using/networking.md#open-preview), then select the linked port in **Containers** again. A working [connection between services](how-it-works/network.md#gossamer) inside Cauldron does not require a published port or a bridge.

## Cauldron opens suspended

Read the warning before selecting **Resume**. If programs will restart from saved files, check which programs are running before repeating any commands. On the **Stopped** screen, select **Start**. See [Suspending and resuming](using/saving.md#suspending-and-resuming).

## Projects are missing

Return to the original browser profile and site, including the same port for a local site. For work started in the [browser extension](installation/extension.md#open-the-editor), use **Open Editor** in its side panel. Look for the project in **Containers**.

The site and the extension have separate storage. Clearing site data deletes the site's copy of your work. Keep the original browser data and copy important Home files separately before [moving work between installations](using/saving.md#moving-work-between-installations).

## Browser storage was cleared

**Keep the page open.** Select **Save Again** if offered. Cauldron can recover only the volumes and containers it still has open. Check the recovery message and copy important files elsewhere before closing the tab. See [Recovering files](using/saving.md#recovering-files).

## Disk full

Keep unsaved edits open. If the warning offers **Resize…**, increase Cauldron's disk limit. If the computer's disk is full, make room outside Cauldron. To review Cauldron's storage, select **Free Space**. Leave items under **Unused, can’t be restored** unchecked. Save your edits again once space is available.

## Interrupted backup restore

If another editor blocks the restore, copy unsaved work elsewhere and finish running jobs before closing the other Cauldron editor tabs. Select **Check backup** and verify the backup date.

**Replace local data** replaces Cauldron's disk and VS Code settings and deletes suspend checkpoints. Back up any destination data you still need before [restoring the backup](using/saving.md#restoring-a-backup). If the backup came from another installation, the destination can discard protected Home files on first access. Recover them at the original installation.

If replacement already started, use **Continue Restore** or **Retry recovery** when offered to finish the same restore. See [Saving and recovery](using/saving.md).

---

[Using Cauldron](using/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
