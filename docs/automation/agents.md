# Coding agents

[Documentation](../README.md) / [Automation](README.md)

You can run coding agents such as Claude Code and Codex alongside your code in Cauldron's Agent panel. Each session gets its own terminal in the open container. An agent can edit the files you see in Explorer, so two sessions in one environment can change the same file.

## Start a session

Start by opening a [development environment](../using/environments.md) in the editor. The folder you see in Explorer is where your agent will start. Check which [files and variables](../using/settings.md#checking-environment-access) the environment makes available to it.

You can try the panel with a plain shell first, even in [Linux (built in)](../using/environments.md#start-with-built-in-linux). Select **Agent** at the top right. If a session is already open, select **New Session** (+) to see the choices. Choose **Terminal** and run `pwd`. You should see the path to the folder in Explorer.

### Run a coding agent

To use an agent that connects directly to sign-in or API servers over HTTPS, connect [cauldron-bridge](../installation/bridge.md) first. An npm install can succeed while the bridge is off because npm can download packages through Cauldron's [web proxy](../how-it-works/network.md#scry). The agent still needs its own connection when it runs.

The panel includes presets that can install an agent if it's missing. Check what your agent needs in the development container.

- Claude Code uses Bash and curl to run its official install script. Check them with `bash --version` and `curl --version`. On the website, connect the bridge first. Claude Code can't run in Linux (built in). Use an environment from an image with glibc or musl, with Bash and curl, such as a Debian or Ubuntu image.
- Codex and OpenCode use `npm` in the container. For example, create a [Node.js environment](../using/environments.md#creating-a-nodejs-environment) and run `npm --version` in its terminal to check.
- Antigravity also uses Bash and curl to run its install script. Use an image with Bash and curl, and check them with `bash --version` and `curl --version`. On the website, connect the bridge first.

Open **Agent** at the top right. If a session is open, select **New Session** (+). Choose your agent and follow any sign-in instructions in the terminal.

Before asking the agent to edit files, ask it to report its working directory. For an environment named `shop`, the default folder is `/workspaces/shop`.

### Running an existing command

To run a program you already have, choose **Another Command…** and enter the command, such as `/bin/sh`. Press Enter to run it once. You can also choose **Terminal** to open the container's shell.

These options skip the installer, which is useful in [standalone containers](../using/containers.md) that lack `/opt/cauldron/bin/sh`. Presets and saved launchers need that shell to look up programs and run installers.

## Environment access

A coding agent can run commands such as `docker ps` through the same engine socket as your shell. **Use Docker** controls access to that socket for the whole environment.

If the panel offers **Always**, **Ask First** and **Never** for Docker access, the choice applies to all agents and terminals in the named environment. To change it later, open that environment and select **Access…** from the panel menu. Look for **Use Docker**. The bundled command supports a [subset of the Docker CLI](../../cli/README.md#docker-cli-compatibility).

## Save a launcher

A launcher saves the command you use to start a session. It can also tell Cauldron how to install a missing program. For example, you can add a Local shell entry that starts `/bin/sh` in a development container.

Open the gear menu, choose [Cauldron Settings](../using/settings.md) > **Agents** and select **Add Agent**. Enter `Local shell` in the optional **Name** field. The shell is already installed, so it only needs a start command. Each **Arguments** field belongs to the command immediately above it.

| Field | Local shell | Codex preset |
| --- | --- | --- |
| **Install Command** | Leave blank | `npm` |
| **Arguments** | Leave blank | `install -g @openai/codex` |
| **Start Command** | `/bin/sh` | `codex` |
| **Arguments** | Leave blank | `--no-daemon` |

Select **Save**. The launcher is available across environments. Each session uses the tools installed in its own container, including `/opt/cauldron/bin/sh` to check that the command exists. In **Agent**, select **Local shell** to start it. If a session is already open, select **New Session** (+) first.

Commands and arguments can use the container's environment variables, such as `--config "$HOME/agent.json"` or `${HOME}/bin/agent`. A value always stays a single argument. To pass the text `$HOME` itself, write `'$HOME'` or `\$HOME`. If a variable isn't set, the session doesn't start and Cauldron names the variable. Every program in the container can read arguments, so don't put secrets in them.

Cauldron runs the installer only when it cannot find the program in the target container. It checks again before starting the session. If the Codex preset needs to install `codex`, that container needs `npm`.

Clear **Enabled** to hide a launcher. **Remove** deletes a custom entry. You can restore a removed preset from the same settings page.

## Switch between sessions

The rows above the terminal act as tabs. Select one to switch sessions. Each row shows the environment or container and the program. Cauldron numbers sessions with the same name. A question mark indicates a session waiting for an answer.

- Select **New Session** (+) to start another program in the editor's current container. Other sessions keep running, even if you hide the panel.
- Double-click a row for another environment or container to open it in the editor. Hold Ctrl (Command on macOS) while double-clicking to open it in another browser tab.
- **Toggle Agent Focus** moves keyboard focus between the editor and **Agent** without changing the selected session. Press Ctrl+Alt+I (Control+Command+I on macOS).
- With a row focused, use the arrow keys to move and Enter or Space to select.

Ending a session interrupts its program and can discard unsent text. If Cauldron warns about unsaved work, select **Cancel** and check the prompt, which may be in another environment window.

To end a running session or close its output after it exits, use the × on its row or press Delete (Command+Backspace on macOS).

## Review changes and marks

When a file count appears below the terminal, select **Review** to compare source files with the snapshot taken before the prompt. The comparison can include edits you or another session made in the meantime. It can omit ignored files and files larger than 2 MiB.

Use **Next Mark** and **Previous Mark** to visit marked lines. In the same environment, type a question below a mark and press Enter to send it to the session that made the mark. That session must still be open in **Agent**, ready for input with no unsent text.

## Cauldron MCP

In **Cauldron Settings**, **Use Cauldron MCP** enables editor tools through the Model Context Protocol. By default it is on for Claude Code and off for the other presets. It works only for the built-in presets, started from the Agent panel with their original **Start Command**, and with the program in a usual folder such as `/usr/local/bin` or `~/.local/bin`. Put options in **Arguments**. With **See and point** allowed under **Access…**, a connected agent can read your selection, check problems and mark lines.

**MCP Install Command** registers Cauldron's MCP server in the agent's own configuration. Cauldron runs it after finding or installing the agent, once in each container and again if you change the command. If it fails, the agent still starts and Cauldron shows the reason. Claude Code refuses a name that it already has, so run `claude mcp remove --scope user cauldron` before the changed command can take effect.

The server is `/opt/cauldron/libexec/editor-mcp`, a program that comes with Cauldron. It finds the editor through variables that Cauldron sets when it starts the agent from the Agent panel. Clearing **Use Cauldron MCP** leaves the entry in place, and an agent started in a terminal also lacks those variables. Without them, the server can't reach the editor and the agent may report that it failed.

The presets start Codex with `--no-daemon` and OpenCode with `--standalone`, so that each session has its own connection to the editor. If your version doesn't know that argument, remove it from **Arguments**.

---

[Automation](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
