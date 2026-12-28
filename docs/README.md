# Cauldron documentation

[Cauldron overview](../README.md)

Cauldron runs Linux containers and Docker Compose stacks in Chrome. The VS Code editor and terminal share a project's files and tools in a development container. Applications and databases can run alongside it, so restarting a service leaves your shell open.

- [**Quick start**](quick-start.md) shows how to save and reopen a file in Cauldron without pulling an image.
- The [**illustrated walkthrough**](how-it-works/README.md) shows how a container runs a Linux program and how Gitea connects to PostgreSQL.

## Getting started

- [Choose an installation](installation/README.md) or [start from a source checkout](installation/README.md#from-a-source-checkout).
- [Install the Chrome extension](installation/extension.md) to keep containers running after closing the editor tab.
- [Install and start `cauldron-bridge`](installation/bridge.md) to reach a container from an app on your computer.

## How Cauldron works

- [Editor and terminals](how-it-works/workspace.md) share the project folder. New shells start in the selected project's container.
- [wci](how-it-works/engine.md), the container engine, creates containers from images and mounts project files.
- [Cauldron's CPU emulator](how-it-works/programs.md) runs Linux programs in Chrome and translates frequently used arm64 code to WebAssembly (Wasm).
- [Baba Yaga](how-it-works/kernel.md), the kernel, handles requests to open files and write to the terminal. Wasm tools make these calls through [wosix](how-it-works/kernel.md#wosix).
- [Project volumes](how-it-works/files.md) keep files across rebuilds. Checkpoints save the state of running programs.
- [Gossamer](how-it-works/network.md) connects Gitea to `db:5432`. [Scry](how-it-works/network.md#scry) handles web requests for supported tools. [`cauldron-bridge`](installation/bridge.md) provides direct network access.

## Using Cauldron

- [Choose a workspace or run a service](using/README.md)
- [Create or reopen a development environment](using/environments.md) and [edit and debug a file](using/editor.md)
- [Install VS Code extensions from Open VSX or VSIX](using/editor.md#installing-vs-code-extensions)
- [Manage containers, images, volumes and networks](using/containers.md) or [run a Compose project](using/compose.md)
- [Publish a port](using/networking.md) and [open Preview](using/networking.md#open-preview)
- [Set variables, mount files and limit resources](using/settings.md)
- [Save work and resume programs](using/saving.md), [download a backup](using/saving.md#downloading-a-backup) or [restore one](using/saving.md#restoring-a-backup)
- [Troubleshoot startup and storage problems](troubleshooting.md) or [check why Preview cannot open an app](troubleshooting.md#preview-does-not-open-the-app)

## Automation

[Choose where to run commands](automation/README.md), [write a script](automation/cli.md) or [start a coding agent](automation/agents.md).

## Reference

The [technical reference](reference/README.md) covers [project configuration](cauldron-file.md), the [Docker Engine API](docker-api.md), [container runtime](machine.md), [file systems](file-systems.md) and [networking](networking.md).

<a id="building-cauldron"></a>

## Development

[Build and test Cauldron](development/README.md) or [package a Pages archive](../tools/pages/README.md#release). The [component guide](development/components.md) locates the code and tests for each part, including the [container engine](../core/README.md), [CPU emulator](../cpu/README.md) and [Scry web proxy](../scry/README.md).

---

[Cauldron overview](../README.md)
