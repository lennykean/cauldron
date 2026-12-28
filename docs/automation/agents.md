# Coding agents

[Documentation](../README.md) / [Automation](README.md)

The **Agent** panel runs a command-line program in its own terminal in the open container. The program can edit the same project files you see in **Explorer**. Two sessions in one project can change the same file.

## Start a session

Open a [dev environment](../using/environments.md) in the editor and select **Agent** at the top right. Presets and saved launchers use the dev environment's `/opt/cauldron/bin/sh` to look up the program before starting it.

An agent can use files and variables available to the project. Check [project access](../using/settings.md#checking-project-access) before starting one.

Choose **Claude Code**, **Codex**, **OpenCode** or **Antigravity**. Cauldron looks for the program in the container and tries to install it if missing. Follow any sign-in instructions in the terminal.

To try the panel without an account, select **Terminal** and run `pwd`. In the [Node.js example](../using/editor.md#running-a-file), it prints `/workspaces/shop`. Run `node sum.js` here to check the last version you saved in the editor.

In a [standalone container](../using/containers.md) without `/opt/cauldron/bin/sh`, use **Terminal** to open the container's shell or **Another Command…** to run an installed program once. For example, enter `/bin/sh` if that shell is available and press Enter. Both choices skip the launcher lookup and installation.

## Project access

If the panel offers **Always**, **Ask First** and **Never** for Docker access, the choice applies to all agents and terminals in the named project. To change it later, open that project and select **Access…** from the panel menu. Look for **Use Docker**. The bundled command supports a [subset of the Docker CLI](../../cli/README.md#docker-cli-compatibility).

## Save a launcher

Open the gear menu and select [**Cauldron Settings**](../using/settings.md). Under **Agents**, select a preset to edit it or **Add Agent** to save a custom command. For a new entry, **Name** is optional.

Each **Arguments** field belongs to the command above it. For example, add a launcher named `Local shell` for a dev environment that has `/bin/sh`. Even with this full path, a saved launcher needs `/opt/cauldron/bin/sh` to check the command. The Codex preset shows how to include an installer.

| Field | Local shell | Codex preset |
| --- | --- | --- |
| **Install Command** | Leave blank | `npm` |
| **Arguments** | Leave blank | `install -g @openai/codex` |
| **Start Command** | `/bin/sh` | `codex` |
| **Arguments** | Leave blank | Leave blank |

Select **Save**. The launcher is available across projects. Each session uses the tools installed in its own container. In **Agent**, select its name to start it. If a session is already open, select **New Session** (+) first.

Cauldron runs the installer only when it cannot find the program in the target container. It checks again before starting the session. If the Codex preset needs to install `codex`, that container needs `npm`.

Clear **Enabled** to hide a launcher. **Remove** deletes a custom entry. You can restore a removed preset from the same settings page.

## Switch between sessions

The rows above the terminal act as tabs. Select one to switch sessions. Each row shows the project or container and the program. Cauldron numbers sessions with the same name. A question mark indicates a session waiting for an answer.

- Select **New Session** (+) to start another program in the editor's current container. Other sessions keep running, even if you hide the panel.
- Double-click a row for another project or container to open it in the editor. Hold Ctrl (Command on macOS) while double-clicking to open it in another browser tab.
- **Toggle Agent Focus** moves keyboard focus between the editor and **Agent** without changing the selected session. Press Ctrl+Alt+I (Control+Command+I on macOS).
- With a row focused, use the arrow keys to move and Enter or Space to select.

Ending a session interrupts its program and can discard unsent text. If Cauldron warns about unsaved work, select **Cancel** and check the prompt, which may be in another project window.

To end a running session or close its output after it exits, use the × on its row or press Delete (Command+Backspace on macOS).

## Review changes and marks

When a file count appears below the terminal, select **Review** to compare project files with the snapshot taken before the prompt. The comparison can include edits you or another session made in the meantime. It can omit ignored files and files larger than 2 MiB.

In **Cauldron Settings**, **Cauldron MCP** enables editor tools through the Model Context Protocol. By default it is on for **Claude Code** and off for **Codex**. Keep the preset's original **Start Command** and put options in **Arguments**. With **See and point** allowed under **Access…**, a connected agent can read your selection, check problems and mark lines.

Use **Next Mark** and **Previous Mark** to visit marked lines. In the same project, type a question below a mark and press Enter to send it to the session that made the mark. That session must still be open in **Agent**, ready for input with no unsent text.

---

[Automation](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
