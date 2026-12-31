# Dev environments

[Documentation](../README.md) / [Using Cauldron](README.md)

An environment groups your source files, development tools and any services you run together. You can start and stop them as a group.

When you open an environment in the editor, Cauldron starts a development container for your shell and tools. It mounts your source files from a separate volume. You can rebuild the container with a different image and keep your code.

You can start with a [Linux shell](#start-with-built-in-linux) or a language template such as [Node.js](#creating-a-nodejs-environment). For [existing code](#opening-existing-code), open a folder or clone a repository. To start just the services, run the [Compose file](compose.md#run-your-own-file).

## Start with built-in Linux

The Linux (built in) template gives you a shell, Git and Vim without downloading an image. It uses the same image as the bundled terminal. To try it, create an environment called `workbench` and check where Cauldron puts your files.

1. Use the editor where you want to keep your files. If you're new to Cauldron, open the [hosted site](https://lennykean.github.io/cauldron/). If you're editing an environment, choose **Show All Containers** in the **Containers** sidebar.
2. Choose **Create Environment** > **Linux (built in)**.
3. Enter an unused name such as `workbench` in **Environment name** and press Enter.
4. When the terminal opens, run `pwd` and `git --version`. For `workbench`, expect `/workspaces/workbench` and a Git version. The folder in Explorer is ready for your files.

For templates marked **Needs a download**, Cauldron needs [access to the image registry](../installation/README.md#choose-an-installation).

## Creating a Node.js environment

The [JavaScript debugging example](editor.md#running-a-file) uses the Node.js template. In this example, you'll create a new environment named `shop`. Cauldron opens an empty folder for your code and starts a development container with Node.js installed.

The template pulls `node:lts-slim` from Docker Hub; see [installation requirements](../installation/README.md#choose-an-installation).

1. On **Get started**, select **Create Environment** > **Node.js** under **Development**. If you're in an environment, choose **Show All Containers** in the **Containers** sidebar first. Above the full list, choose **Create Environment** > **Node.js**.
2. Enter `shop` in **Environment name** and press `Enter`. If the name is taken, choose an unused name and substitute it throughout the example.
3. Wait for the terminal prompt and run `pwd`.

The environment is ready when Explorer shows `shop` and the terminal prints `/workspaces/shop`. Cauldron names the development container `shop-dev`. That's the name you'll see on the terminal tab.

You can now write and debug a [script](editor.md#running-a-file) in `shop`.

### Choosing another image

To start with a specific image, press `F1` to open the Command Palette and choose **Containers: Create Environment…**. For example, enter `node:24-alpine` and select **Create Environment with node:24-alpine**.

## Rebuilding a development container

Use **Rebuild** when you want a fresh development container and want to keep your source files. Cauldron ends the programs in the old container and replaces it. **Files and tools stored only in that container are lost.** Cauldron mounts the same [environment volume](../how-it-works/files.md) in the new container.

You can see what survives by rebuilding the [`shop` environment](#creating-a-nodejs-environment) after saving [`sum.js`](editor.md#running-a-file) in `/workspaces/shop`. The file should run in the new container exactly as you left it.

1. Save `sum.js` and finish running jobs. Copy any other work you need from outside persistent mounts into the environment folder or download a [backup](saving.md#downloading-a-backup) first.
2. In the **Containers** sidebar, select **Show All Containers**. On the `shop` environment row, select **More** > **Rebuild**.
3. Wait for setup to finish. Reopen `sum.js` in **Explorer** and check that it matches your last save.
4. In the new `shop-dev` shell, run `node sum.js`. Expect `The sum is 6` for the original file or `The sum is 7` if you saved the edit in the [debugger exercise](editor.md#inspecting-a-variable).

If the shell does not return, check the environment tab for a [startup error](../troubleshooting.md#environment-startup-fails).

## Opening existing code

To bring existing code into Cauldron, import a [local folder](#import-a-folder) or clone a [Git repository](#clone-a-repository). Either way, you work on a copy in an environment volume. Your original folder stays unchanged.

You can import a folder on any installation. On the hosted site, connect the [bridge](../installation/bridge.md) if setup needs images from Docker Hub. For **Clone Repository**, use the [browser extension](../installation/extension.md) or a [full local build](../installation/README.md#from-a-source-checkout). The hosted site has no Git proxy.

### Clone a repository

If an environment is open, choose **Show All Containers** in the **Containers** sidebar. On **Get started**, choose **Clone Repository** under **Development**. Paste the Git URL in the field that appears or above an existing container list. If you reuse an environment name for the same Git address, branch and folder, Cauldron can reconnect [retained data volumes](../docker-api.md#retained-environment-volumes). Choose **Clone without Running** to inspect the files before running the environment's setup, or select the **Clone** entry to start the environment.

### Import a folder

**Before choosing or dropping a folder, check it for private files.** Cauldron can copy `.env` and other files listed in `.gitignore` when they are 256 KiB or smaller and their folder is included. Setup commands can read those files, and Compose can pass their values to services. Import a copy containing only what you want the environment to use.

To copy a folder from your computer, choose **Open Folder** under **Development** or **More** > **Open Folder…** above an existing list. Choose the folder containing the environment configuration, for example one of the [sample environments](../../templates/README.md). If you drop a folder with a Compose file and Cauldron offers a choice, select **Open** for an editor and shell alongside the services or **Only Run…** for just the services.

To bring your edits back to your computer, download the [changed files or folder](saving.md#downloading-files-and-folders).

Cauldron skips untracked `node_modules` folders when copying the folder. For details, expand **Not copied from this Mac** or **Not copied from this PC** on the environment tab.

Cauldron looks for a [`.cauldron` file](../cauldron-file.md), `devcontainer.json`, Compose files, a Dockerfile and language files such as `package.json` to choose tools and services. Check the environment tab for setup progress and any missing [variables or files](settings.md#checking-environment-access).

## Returning to an environment

Return to the same browser profile and site, including the port, or to the same browser extension. If Cauldron is suspended, select **Resume**. Select the environment name in **Containers**. On the web, you can bookmark the environment address, which includes `?project=shop` for this example.

To switch while editing, select the name at the top left of the window. Choose your environment under **Environments** (`shop` in the walkthrough), or use **New tab** next to its name to keep both editors open. Choose **Cauldron** under **This machine** to return to all containers.

Switching environments leaves their containers running. Save changes before choosing **Stop**. Stopping the development container ends its programs and closes its files and terminals. When **Explorer** shows **Stopped**, select **Start** to reopen the files with a new shell. See [Saving and restoring work](saving.md).

## Choosing a folder in Explorer

To inspect files from several places together, switch to **Cauldron** at the top left. Open **Explorer** and choose **Open Volume or Container…**. Select a name from the list. Repeat to add more top-level folders to the workspace.

| Selection | Folder in Explorer |
| --- | --- |
| **Environments** | The environment's folder in its volume. Choose the name you gave the environment, such as `shop` in the walkthrough. |
| **Volumes** | The root of a volume. |
| **Containers** | The container's file system, starting at `/`. In `shop-dev`, the source folder is under `/workspaces/shop`. |
| **Cauldron** | **Cauldron Home** (`~`). |

Right-click a top-level folder and select **Close This Folder** to hide it while keeping the files.

Opening a volume leaves the [terminal in Cauldron](../how-it-works/workspace.md). To work inside a running container, use the menu at the top left and select its name under **Containers**. The editor opens its working directory, or `/` if none is set.

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
