# Command line

[Documentation](../README.md) / [Automation](README.md)

Cauldron's [bundled terminal](../../cli/terminal/README.md) runs in a container of its own. Its `cauldron` command talks to the [same engine as the editor](../how-it-works/engine.md). Here `docker` runs the same client, and `docker-compose` runs `cauldron compose`.

Choose the terminal by what you want to manage.

- **All projects.** With no project or container open, select **Open Terminal** under **Get started** or press Ctrl+Backquote. From a project, select its name at the top left, choose **Cauldron** under **This machine** and open a new terminal. Its tab is named `cauldron-terminal` or a numbered variant.
- **One project.** Open a terminal in the [dev environment](../using/environments.md). For the Node.js example, the tab is `shop-dev` and `pwd` prints `/workspaces/shop`. By default, `docker ps` lists only this project's running containers. To review Docker access, select the project name, then **Access…** > **Use Docker**. The choice applies to all terminals and agents in the project.

## Run a container

In Cauldron's own terminal, run these commands with the bundled image. Neither needs a registry.

```sh
cauldron ps -a
docker run --rm cauldron/terminal echo ready
```

The first command lists [containers](../using/containers.md), including the terminal itself. Look for `cauldron/terminal` under `IMAGE`. The second starts another container, prints `ready` and removes that container when the command exits.

Add `--help` to a command to see its options, for example `cauldron run --help`.

## Run a command in a project

In the bundled terminal, run `cauldron project-ls --format '{{.Name}} {{.Status}} {{.Container}}'`. To find a running dev container, choose a line with `running` followed by a container ID, such as the one for the [Node.js project](../using/environments.md#creating-a-nodejs-project) named `shop`.

Projects started with **Only Run…** can also show `running`, but the ID is blank because only the services are running. To add a dev container, select **More** > **Open in Editor** on the project row in **Containers**.

Use your project's name in place of `shop`. If no project matches, `cauldron open` can create one from an image or repository.

```sh
cauldron open shop pwd
```

This starts the project if needed, prints its working directory and returns to the bundled terminal. Use `cauldron open shop` to work in an interactive shell. Type `exit` to return to Cauldron's terminal.

`cauldron open` runs your command as soon as the dev container is available. Setup commands and services can still be starting when it returns. If a script depends on setup in an existing project, run `cauldron project-start shop` first. It waits for the startup operation to finish. Continue only if it succeeds, and check that any service you need is accepting requests.

## Use container lists in scripts

```sh
docker ps -a --format '{{.Names}} {{.State}}'
docker ps -a --format json
```

Both commands include stopped containers visible to the current terminal. The first prints names and states without a heading. The second writes one JSON object per container, one per line.

## Choose an engine

Run `docker version` to check both ends of the connection. With the bundled client and the editor's engine, **Client** and **Server** both name Cauldron. A project image can supply its own Docker client. Run `/opt/cauldron/bin/cauldron version` there to call Cauldron's client directly.

By default the client uses `/var/run/docker.sock` inside Cauldron. To select another Docker engine, use `--host` or `DOCKER_HOST`. The client supports Unix sockets and plain TCP. Project commands and Cauldron's [Compose](../using/compose.md) commands require Cauldron's engine. See the [command reference](../../cli/README.md) for other [differences from Docker](../../cli/README.md#docker-cli-compatibility).

---

[Automation](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
