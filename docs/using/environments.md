# Dev environments

[Documentation](../README.md) / [Using Cauldron](README.md)

## Creating a Node.js project

Start with an unused project name, `shop`. The **Node.js** template gives you an empty folder for your code and a container named `shop-dev` to run Node.js. The editor and new terminals open in that folder. You can add [Compose services](compose.md) later if your app needs a database.

If `node:lts-slim` is missing, Cauldron needs to pull it. Use a [full local build](../installation/README.md#from-a-source-checkout) or [open the editor from the Chrome extension](../installation/extension.md#open-the-editor). The static site has no registry or Git proxy. The extension and a site at a different address each have separate storage. Keep the original site data while you [move existing work](saving.md#moving-work-between-installations).

1. On the **Get started** screen, select **Node.js** under **Development**. If you are editing a project, open **Containers** in the Activity Bar and choose **Show All Containers**. Above an existing list, choose **Create Environment** > **Node.js**.
2. Enter `shop` in **Project name** and press `Enter`. If the name is taken, choose an unused name and substitute it throughout the example.
3. **Explorer** shows `shop` in `shop-dev`. The folder can appear while the image is downloading. Wait for the shell prompt, then run `pwd` to check that the working directory is `/workspaces/shop`.
4. [Create and run `sum.js`](editor.md#running-a-file). When `node sum.js` prints `The sum is 6`, continue with the debugger or [rebuild the example](#rebuilding-a-development-container).

To start with a specific image, press `F1` to open the Command Palette and choose **Containers: Create Environment…**. For example, enter `node:24-alpine` and select **Create Environment with node:24-alpine**.

## Rebuilding a development container

Try this optional check on the disposable `shop` example. **Rebuild** replaces `shop-dev` and ends its programs. You lose files and installed tools kept only in that container's writable layer. Cauldron mounts the [project volume](../how-it-works/files.md) in the replacement, so saved files in `/workspaces/shop` stay available.

1. Save `sum.js` and finish running jobs. Copy any other work you need from outside persistent mounts into the project folder or [download a backup](saving.md#downloading-a-backup) first.
2. In the **Containers** sidebar, select **Show All Containers**. On the `shop` project row, select **More** > **Rebuild**.
3. Wait for setup to finish. Reopen `sum.js` in **Explorer** and check that it matches your last save.
4. In the new `shop-dev` shell, run `node sum.js`. Expect `The sum is 6` for the original file or `The sum is 7` if you saved the edit in the [debugger exercise](editor.md#inspecting-a-variable).

If the shell does not return, check the project tab and follow [Project startup fails](../troubleshooting.md#project-startup-fails).

## Opening existing code

If a project is open, choose **Show All Containers** in the **Containers** sidebar. On **Get started**, choose **Clone Repository** under **Development**. Paste the Git URL in the field that appears or above an existing container list. If you reuse a project name for the same Git address, branch and folder, Cauldron can reconnect [retained data volumes](../docker-api.md#retained-project-volumes). Choose **Clone without Running** to inspect the files before running the project’s setup, or select the **Clone** entry to start the environment.

**Before choosing or dropping a folder, check it for private files.** Cauldron can copy `.env` and other files listed in `.gitignore` when they are 256 KiB or smaller and their folder is included. Setup commands can read those files, and Compose can pass their values to services. Import a copy containing only what you want the project to use.

To import a project from your computer, choose **Open Folder** under **Development** or **More** > **Open Folder…** above an existing list. Choose the folder containing the project configuration, for example one of the [sample projects](../../templates/README.md). If you drop a folder with a Compose file and Cauldron offers a choice, select **Open** for an editor and shell alongside the services or **Only Run…** for just the services.

Cauldron copies the folder into a project volume. Edits affect that copy. The original folder stays unchanged. To bring your edits back to your computer, [download the changed files or folder](saving.md#downloading-files-and-folders).

Cauldron skips untracked `node_modules` folders when copying the project. For details, expand **Not copied from this Mac** or **Not copied from this PC** on the project tab.

Cauldron looks for a [`.cauldron` file](../cauldron-file.md), `devcontainer.json`, Compose files, a Dockerfile and language files such as `package.json` to choose tools and services. Check the project tab for setup progress and any missing [variables or files](settings.md#checking-project-access).

## Returning to a project

Return to the same browser profile and site, including the port, or to the same browser extension. If Cauldron is suspended, select **Resume**. Select the project name in **Containers**. On the web, you can bookmark the project address, which includes `?project=shop` for this example.

To switch while editing, select the name at the top left of the window. Choose `shop` under **Projects**, or use **New tab** next to its name to keep both editors open. Choose **Cauldron** under **This machine** to return to all containers.

Switching projects leaves their containers running. Save changes before choosing **Stop**. Stopping the development container ends its programs and closes its files and terminals. When **Explorer** shows **Stopped**, select **Start** to reopen the files with a new shell. See [Saving and restoring work](saving.md).

## Choosing a folder in Explorer

To inspect files from several places together, switch to **Cauldron** at the top left. Open **Explorer** and choose **Open Volume or Container…**. Select a name from the list. Repeat to add more top-level folders to the workspace.

| Selection | Folder in Explorer |
| --- | --- |
| **Projects** | The project's folder in its volume. Choose `shop` for the files you edit. |
| **Volumes** | The root of a volume. |
| **Containers** | The container's file system, starting at `/`. In `shop-dev`, the project is under `/workspaces/shop`. |
| **Cauldron** | **Cauldron Home** (`~`). |

Right-click a top-level folder and select **Close This Folder** to hide it while keeping the files.

Opening a volume leaves the [terminal in Cauldron](../how-it-works/workspace.md). To work inside a running container, use the menu at the top left and select its name under **Containers**. The editor opens its working directory, or `/` if none is set.

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
