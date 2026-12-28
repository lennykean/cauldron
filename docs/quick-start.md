# Quick start

[Documentation](README.md)

Use the bundled terminal to save a note, then open the same file in the editor. The terminal image comes with Cauldron, so this works on the static site without a connection to Docker Hub.

To [run Cauldron locally](installation/README.md#from-a-source-checkout), clone this repository and [set up the build tools](development/README.md#build-requirements). Run `tools/try.sh` from the repository root. The script opens the editor in your default browser. If the editor doesn’t open in Chrome or Brave, paste the printed address into a regular window in either browser.

If someone hosts Cauldron for you, open the address they provide in a regular Chrome or Brave window. If they supplied `cauldron-pages.tar.gz`, follow the [Pages archive instructions](installation/README.md#from-a-pages-archive).

## Open a terminal

On the first visit, the **Containers** tab shows **Get started**. Select **Open Terminal**.

![Open Terminal has keyboard focus in Get started.](screenshots/open-terminal.png)

On a return visit, the terminal panel can show a shell in another container.

1. If a project or container is open, select its name at the top left and choose **Cauldron** under **This machine**.
2. If the terminal panel is hidden, press Ctrl+Backquote. If no terminal was open, use the new bundled shell.
3. If an existing terminal appears or you’re unsure which shell is active, select the arrow beside **New Terminal** (the plus sign), then choose **Cauldron**.

At the new prompt in the bottom panel, run these commands one at a time.

```sh
pwd
docker ps
```

In a fresh terminal, `pwd` prints `/root`. If you opened a volume in Explorer, the shell can start in that volume instead.

`docker ps` lists running containers in Cauldron, including the one running your shell. Look for `cauldron/terminal` under `IMAGE`. The first terminal usually has `cauldron-terminal` under `NAMES`. Several terminals can use the same image.

## Save and reopen a file

In the bundled terminal, `~` means **Cauldron Home** (`/root`). Create a note there. The parentheses limit overwrite protection (`set -C`) to this command.

```sh
(set -C && echo Bread and coffee > ~/notes.txt)
```

On success the prompt returns without any output. If the shell reports `File exists`, retry with an unused name such as `~/notes-2.txt`. The original file stays unchanged. Use the new name in Explorer and after a reload.

1. Open **Explorer**. If `~` is missing, hover over the file list heading, select **Open Volume or Container…** (the folder icon) and choose `~` (**Cauldron Home**).
2. Under `~`, double-click the note you just created. The editor shows `Bread and coffee`.
3. Close only the note's editor tab. Reopen the file in **Explorer** and check the text.

The note belongs to Home. A project has a separate volume for its files. See [Editor and terminals](how-it-works/workspace.md) for the folder each shell uses.

## Optional reload check

On the web, Cauldron runs the container engine in one tab and shares it with other tabs at the same site. Reloading that tab interrupts running programs in **all connected tabs**.

Even after a shell command finishes, Cauldron may still be writing files to disk.

1. Save work in every tab. In the gear menu, choose [**Suspend**](using/saving.md#suspending-and-resuming) and wait for **Suspended**. If the checkpoint fails, keep Cauldron open and skip the reload.
2. Reload the tab at the same site address in the same browser profile. Select **Resume** if prompted. Programs can continue from where they stopped only with a usable checkpoint.
3. [Open the bundled shell](#open-a-terminal). Read your note, replacing `notes.txt` with the filename you used.

```sh
cat ~/notes.txt
```

The terminal prints `Bread and coffee`. Home keeps the saved file even when programs restart. Before clearing site data, [back up your projects](using/saving.md#downloading-a-backup) and keep a separate copy of important files from Home.

## Run a container or start a project

On the static site, [start a second container with a volume](using/containers.md#run-a-container-and-keep-a-file). This uses the same bundled image.

The Node.js template needs to pull `node:lts-slim` from Docker Hub if the image is missing. The static site has no registry proxy. [Install the Chrome extension](installation/extension.md) and [open its editor](installation/extension.md#open-the-editor), or use a [full local build](installation/README.md#from-a-source-checkout).

To find the note again, use the same browser profile and the same protocol, host and port. Different paths on that site share storage. Restoring a backup at one path replaces Cauldron data for all of them. The Chrome extension has separate storage.

Keep the original installation and copy important Home files separately before [moving projects](using/saving.md#moving-work-between-installations). Protected Home files can be lost at the destination.

To [create `shop`](using/environments.md#creating-a-nodejs-project), choose **Node.js** under **Development** on **Get started**. If a project is open, select **Show All Containers** in the **Containers** sidebar. Above an existing list, choose **Create Environment** > **Node.js**. Then [run a Node.js file](using/editor.md#running-a-file) in the project terminal.

---

[Installation](installation/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
