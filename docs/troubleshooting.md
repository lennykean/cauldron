# Troubleshooting Cauldron

[Documentation](README.md)

If work has disappeared, keep the affected tabs open. Check which [installation](#environments-are-missing) you opened before restoring a backup. If the browser cleared storage, recover your [open files](#browser-storage-was-cleared) before closing a tab.

## No cached images

The bundled `cauldron/terminal` image works without a registry. Look for **Built in** beside it under **Images**, or choose **Create Environment** > [Linux (built in)](using/environments.md#start-with-built-in-linux) to start coding. Cauldron hides the internal `cauldron/tools` image.

If your build doesn't show the bundled image, open the [bundled terminal](quick-start.md#open-a-terminal) and run `docker ps`. Look for `cauldron/terminal` under `IMAGE`.

## Image search or a pull fails

On the hosted site or a locally served Pages archive, Cauldron needs a connected bridge to reach Docker Hub. If the site reports that it can't download images by itself, the error includes two options.

- **Turn On Bridge** connects the site to [cauldron-bridge](installation/bridge.md). Once it connects, retry the download in the same environment.
- **Use built-in Linux** creates a fresh environment with a shell, Git and Vim. Files in the original environment stay there.

To pull images without the bridge, install the [browser extension](installation/extension.md) and open its editor, or use a [full local build](installation/README.md#from-a-source-checkout). The extension has [separate storage](#environments-are-missing). Your existing environments stay on the original site. The extension still needs the bridge for [Preview](using/networking.md#open-preview).

Under **Images**, select **Pull Image** or use **Pull Image…** beside the heading. Enter the name and tag, such as `alpine:3.20.5`, and select **Pull**. To correct a tag after a failed pull, select **Pull Another…**. **Try Again** repeats the same request. When the pull completes, run the [downloaded image](using/containers.md#pull-and-run-an-image).

## A container is missing from `docker ps`

Run `docker ps -a` to include stopped containers. In an environment terminal, the list normally covers that environment only. Open [Cauldron's own terminal](automation/cli.md) to check all environments, then check the [client and engine](automation/cli.md#choose-an-engine) if the container is still missing.

## Environment startup fails

Open the environment from **Containers** and read the error on the failed row. On the hosted site, check whether setup needs a [Docker Hub image](#image-search-or-a-pull-fails). For Git clones, use the [browser extension](installation/extension.md) or a [full local build](installation/README.md#from-a-source-checkout) (managed HTTPS Git sign-in requires the full local build's proxy).

For a failed build, select **All Output** if available. If the error points to a file and line, correct the error, save the file and select **Try Again**. For an existing [container](using/containers.md), check **Logs** before selecting **Start Again**.

If a service says it needs `.env`, **Choose File…** copies a file into the environment. Only supply values you want the environment to use. If **Create from .env.example** leaves empty values, select **Open .env**, fill them in and save.

## Preview does not open the app

Check **Logs** for the port the app listens on. In **Containers**, check the published port for that service. For example, `8080:80` sends requests from port `8080` to a server listening on port `80` in the container.

| Message | What to do |
| --- | --- |
| No server listening on port `3000` | The dev environment is running. Restart the app from [Preview](using/networking.md#restart-an-app-from-preview) with **Run Task…** or **Open Terminal**. Preview reconnects when the port reopens. |
| Nothing at `localhost:8080` | Start the named container if it is stopped. Check the [published port](using/networking.md). For `8081:80`, open `localhost:8081` in Preview. |
| cauldron-bridge required | Select **Allow Mac apps…** or **Allow PC apps…**. Install and start [cauldron-bridge](installation/bridge.md) on your computer. Check for **Connected** under **Cauldron Settings** > **Bridge**. |
| Port unavailable | Select **Open Bridge**. For **Port in use**, choose a free host port. In a [Compose file](using/compose.md), change `8080:80` to `8081:80` if `8081` is free. Save work and finish jobs in the affected service before applying the [Compose changes](using/compose.md#change-a-running-compose-stack). |

Check the [Preview connection](using/networking.md#open-preview) for your installation, then select the linked port in **Containers** again. If the bridge has opened the port but the app won't display in Preview, use **Open localhost:8080** in the Preview toolbar to try a separate browser tab. The button shows your actual outside port.

A working [connection between services](how-it-works/network.md#gossamer) inside Cauldron does not require a published port or a bridge.

## Cauldron opens suspended

Read the warning before selecting **Resume**. If programs will restart from saved files, check which programs are running before repeating any commands. On the **Stopped** screen, select **Start**. See [Suspend and Resume](using/saving.md#suspending-and-resuming).

## Environments are missing

Return to the original browser profile and site, including the same port for a local site. For work started in the [browser extension](installation/extension.md#open-the-editor), use **Open Editor** in its side panel. Look for the environment in **Containers**.

The site and the extension have separate storage. Clearing site data deletes the site's copy of your work. Keep the original browser data and copy important Home files separately before moving work to [another installation](using/saving.md#moving-work-between-installations).

## Browser storage was cleared

**Keep the page open.** Select **Save Again** if offered. Cauldron can recover only the volumes and containers it still has open. Check the recovery message and copy important files elsewhere before closing the tab. See [file recovery](using/saving.md#recovering-files).

## Disk full

Keep unsaved edits open. If the warning offers **Resize…**, increase Cauldron's disk limit. If the computer's disk is full, make room outside Cauldron. To review Cauldron's storage, select **Free Space**. Leave items under **Unused, can't be restored** unchecked. Save your edits again once space is available.

## Interrupted backup restore

If another editor blocks the restore, copy unsaved work elsewhere and finish running jobs before closing the other Cauldron editor tabs. Select **Check backup** and verify the backup date.

**Replace local data** replaces Cauldron's disk and VS Code settings and deletes suspend checkpoints. Back up any destination data you still need before restoring the [backup](using/saving.md#restoring-a-backup). If the backup came from another installation, the destination can discard protected Home files on first access. Recover them at the original installation.

If replacement already started, use **Continue Restore** or **Retry recovery** when offered to finish the same restore. See [Saving and recovery](using/saving.md).

---

[Using Cauldron](using/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
