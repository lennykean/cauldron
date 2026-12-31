# Automation

[Documentation](../README.md)

You can start containers from a script, run a command in an environment or let a coding agent work on your files. All three use the same Cauldron engine as the editor.

| Where the command runs | What it can do by default |
| --- | --- |
| [Bundled terminal](cli.md#run-a-container) | List containers across environments and run commands in a named environment with [`cauldron open`](cli.md#run-a-command-in-an-environment). |
| [Environment terminal](../using/editor.md#choosing-a-terminal) | Work with the environment's files, tools and services. A `docker ps` here normally lists just that environment's running containers. |
| [Agent panel](agents.md) in an environment | Run a coding agent in its own terminal with access to the same source files and tools. |

The bundled `docker` command talks to the engine through a Docker-compatible socket. In an environment, **Use Docker** controls whether programs can open that socket. This setting covers the Docker CLI, Compose and other clients. Changing it for an agent also changes it for your environment terminals.

See [environment access](agents.md#environment-access) and [supported Docker commands](../../cli/README.md#docker-cli-compatibility).

---

[Documentation](../README.md) | [Cauldron overview](../../README.md)
