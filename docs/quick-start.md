# Quick start

[Documentation](README.md) / [Installation](installation/README.md)

Cauldron comes with a terminal that runs in a Linux container. In this quick start, you'll use it to run a command in a second container.

Open [Cauldron](https://lennykean.github.io/cauldron/) in a regular window of a Chromium-based browser. Everything you need is included. If you already have the [browser extension](installation/extension.md), you can follow along in its editor instead.

## Open a terminal

On your first visit, select **Open Terminal** under **Get started** in the **Containers** tab. This opens the bundled terminal, where you can manage all the containers in Cauldron.

If **Get started** isn't visible, open the bundled terminal from your current workspace.

1. If an environment or container is open, select its name at the top left and choose **Cauldron** under **This machine**. If you're already in **Cauldron**, skip this step.
2. If the terminal panel is hidden, press Ctrl+Backquote.
3. If the panel opens a new bundled shell, you're ready. Otherwise, select the arrow beside **New Terminal** (+) and choose **Cauldron**.

Check the tab in the terminal panel. Look for `cauldron-terminal` or a numbered variant. A name like `shop-dev` means you're in the development container for an environment, a group of files, tools and services for one app. That shell normally sees only the environment's containers.

## Run a temporary container

Wait for a prompt ending in `#` in the bottom panel. If you already ran the three commands in the [README](../README.md#quick-start), you can pick up at `docker ps -a` below.

First, check which engine the bundled `docker` command uses.

```sh
docker version
```

Both `Client` and `Server` should name Cauldron. Now list the running containers.

```sh
docker ps
```

Look for `cauldron/terminal` under `IMAGE`. That's the image Cauldron used to start your shell. Now use it to run `echo ready` in a second container.

```sh
docker run --rm cauldron/terminal echo ready
```

After the second container prints `ready` and exits, list all containers, including stopped ones.

```sh
docker ps -a
```

The container running your shell is still there. Cauldron removed the second one as soon as it exited because you used `--rm`.

Try the [networking example](using/networking.md#send-a-request-between-two-containers) to send an HTTP request between two containers, or keep going to see how your shell and the editor share files.

## Save and reopen a file

You can open files from the bundled terminal in Cauldron's VS Code editor. Try writing a note in the shell, changing it in the editor and reading the change back in the shell.

Save the note in Cauldron Home, a directory that all your bundled terminals share. Cauldron mounts it at `/root`, so you can use `~` to reach it from any folder.

```sh
echo "Bread and coffee" > ~/notes.txt
```

If you already have a `~/notes.txt` file you want to keep, choose another filename such as `~/notes-2.txt` and use it for the rest of this guide.

1. Open **Explorer**. If `~` is missing, hover over the file list heading, select **Open Volume or Container…** (the folder icon) and choose `~` (**Cauldron Home**).
2. Double-click `notes.txt`. You should see `Bread and coffee`.
3. Change the line to `Bread, coffee and milk`. Save with Ctrl+S or Cmd+S on macOS.
4. Close the file's editor tab, reopen it from Explorer and compare the text with the output of this command.

```sh
cat ~/notes.txt
```

Both should show `Bread, coffee and milk`. The editor and shell share this file. A [development environment](using/environments.md) has its own volume. In an environment terminal, `~` refers to the home directory inside that container.

## Optional reload check

Cauldron keeps the contents of Home between visits. To check this with your note, you can reload the page and read it from the terminal.

**Reloading the web tab that runs the engine interrupts programs in every connected tab.** Skip this check if other work is running.

1. Save changes in every tab. From the gear menu, choose [Suspend](using/saving.md#suspending-and-resuming) and wait for **Suspended**. If the checkpoint fails, keep Cauldron open and skip the reload.
2. Reload the same tab. Select **Resume** if prompted.
3. Open the [bundled terminal](#open-a-terminal) and run `cat ~/notes.txt` again. The edited note should still be there, even if the shell restarted.

Return with the same browser profile, protocol, host and port (the extension keeps separate storage). See [Saving and restoring work](using/saving.md#moving-work-between-installations) before clearing site data or moving installations.

## Run a container or start an environment

- **Any installation:** Mount a [volume](using/containers.md#run-a-container-and-keep-a-file) and inspect its files after removing the container.
- **No image download:** Create a [Linux environment](using/environments.md#start-with-built-in-linux) with a shell, Git and Vim.
- **With Docker Hub access:** Create a [Node.js environment](using/environments.md#creating-a-nodejs-environment) and debug a [JavaScript file](using/editor.md).
- **With Docker Hub access and Preview:** Run [nginx](using/networking.md#publish-a-port) or set up [Gitea and PostgreSQL](using/compose.md#run-gitea-with-postgresql). See [installation requirements](installation/README.md#choose-an-installation).

---

[Installation](installation/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
