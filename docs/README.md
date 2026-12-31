# Cauldron documentation

[Cauldron overview](../README.md)

Cauldron runs Linux containers in your browser. You can manage them from a terminal, run a Compose stack or work on an app in the built-in VS Code editor. An environment groups your app's files, tools and services so you can work on them together.

## Getting started

Open [Cauldron](https://lennykean.github.io/cauldron/) and follow the [quick start](quick-start.md) to run a container. The [networking example](using/networking.md#send-a-request-between-two-containers) shows how to send a request from one container to another.

On the hosted site you can also keep files in a [volume](using/containers.md#run-a-container-and-keep-a-file) or create a [Linux environment](using/environments.md#start-with-built-in-linux) with the built-in shell, Git and Vim.

The optional [cauldron-bridge](installation/bridge.md) program lets containers connect to outside servers and lets desktop apps reach containers. For Docker Hub, Preview and Git support across the hosted site, browser extension and local build, see [Choose an installation](installation/README.md#choose-an-installation).

## Using Cauldron

| I want to… | Start here |
| --- | --- |
| Write and debug code | [Node.js environment](using/environments.md#creating-a-nodejs-environment) · [Existing code](using/environments.md#opening-existing-code) · [JavaScript debugger](using/editor.md) |
| Use coding agents | [Agent panel](automation/agents.md) · [Review changes and marks](automation/agents.md#review-changes-and-marks) · [Docker access](automation/agents.md#environment-access) |
| Set up my editor | [VS Code extensions](using/editor.md#installing-vs-code-extensions) · [Variables, mounts and resources](using/settings.md) |
| Run services | [nginx](using/containers.md#pull-and-run-an-image) · [Gitea with PostgreSQL](using/compose.md#run-gitea-with-postgresql) · [Your own Compose file](using/compose.md#run-your-own-file) |
| Connect to a service | [Published ports](using/networking.md#publish-a-port) · [Preview](using/networking.md#open-preview) · [Desktop apps and the bridge](installation/bridge.md) |
| Connect from a container | [Other containers](using/networking.md#send-a-request-between-two-containers) · [Internet and private addresses](using/networking.md#reach-the-internet-or-a-private-address) |
| Keep or move work | [Suspend and Resume](using/saving.md#suspending-and-resuming) · [File downloads](using/saving.md#downloading-files-and-folders) · [Backups and recovery](using/saving.md#downloading-a-backup) |

See [Using Cauldron](using/README.md) for menu locations on first visit and in an existing workspace.

## Troubleshooting

[Image pulls fail](troubleshooting.md#image-search-or-a-pull-fails) · [Environment won't start](troubleshooting.md#environment-startup-fails) · [Preview won't open](troubleshooting.md#preview-does-not-open-the-app) · [Missing environments](troubleshooting.md#environments-are-missing) · [All symptoms](troubleshooting.md)

## Automation

The [automation guide](automation/README.md) explains which files and containers your [shell commands](automation/cli.md) and [coding agents](automation/agents.md) can access.

## Reference

The [technical reference](reference/README.md) covers [what works and current limits](compatibility.md), [environment configuration](cauldron-file.md), the [Docker Engine API](docker-api.md), [container runtime](machine.md), [file systems](file-systems.md) and [networking](networking.md).

## How Cauldron works

The [architecture overview](how-it-works/README.md) follows nginx from a click in the editor to a running web server.

[Editor and terminals](how-it-works/workspace.md) · [Container engine](how-it-works/engine.md) · [CPU emulator](how-it-works/programs.md) · [Linux compatibility layer](how-it-works/kernel.md) · [Storage](how-it-works/files.md) · [Networking](how-it-works/network.md)

## Development

The [development guide](development/README.md) covers local builds and tests. For static hosting, package a [Pages archive](../tools/pages/README.md#release). The [component guide](development/components.md) locates the code and tests for each part, including the [container engine](../core/README.md), [CPU emulator](../cpu/README.md) and [Scry web proxy](../scry/README.md).

---

[Cauldron overview](../README.md)
