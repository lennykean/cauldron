# Command line

[Documentation](../README.md) / [Automation](README.md)

In [Cauldron's bundled terminal](../quick-start.md#open-a-terminal), `docker` and `cauldron` run the same client. It talks to Cauldron's container engine by default. Use `docker` for familiar commands and `cauldron` for environment operations such as `cauldron open`. The bundled `docker-compose` command runs `cauldron compose`.

The examples below use the bundled terminal so you can see containers across environments. On **Get started**, select **Open Terminal**. If you're already working in an environment, switch to the [bundled terminal](../quick-start.md#open-a-terminal). Look for `cauldron-terminal` or a numbered variant on its tab.

A terminal inside a [development environment](../using/environments.md) normally sees only that environment's containers. For example, the `shop-dev` terminal belongs to the `shop` environment. Select the environment name, then **Access…** > **Use Docker** to review which programs can use the engine socket. The setting applies to all terminals and agents in that environment.

## Run a container

To see how the two command names work together, use `cauldron` to list your [containers](../using/containers.md) and `docker` to start a new one. Both commands below use the same engine. You already have the image you need because it runs your terminal.

```sh
cauldron ps -a
docker run --rm cauldron/terminal echo ready
```

Look for `cauldron/terminal` under `IMAGE` in the first command's output. The second command starts a container from that image, prints `ready` and removes the new container when it exits.

Add `--help` to a command to see its options, for example `cauldron run --help`.

## Run a command in an environment

With `cauldron open`, you can run a command in a development container and get the result back in your current shell. Try asking an environment for its working directory.

Use an existing environment or create a [Node.js environment](../using/environments.md#creating-a-nodejs-environment) named `shop`. If you just created it, you're already in its development container, `shop-dev`. Switch back to the [bundled terminal](../quick-start.md#open-a-terminal) to try running a command from outside.

First, list your environments. The CLI uses the prefix `project-` for commands that manage them.

```sh
cauldron project-ls --format '{{.Name}} {{.Status}} {{.Container}}'
```

Find the row for your environment and check for a development container ID. Both `running` and `stopped` work here. The next command starts a stopped container.

If the ID is blank, you may have started just the Compose services with **Only Run…**. To add a development container, select **More** > **Open in Editor** on the environment row in **Containers**. Once it opens, return to the [bundled terminal](../quick-start.md#open-a-terminal).

Now run `pwd` in that environment. Use the exact name from the list in place of `shop`. If no environment matches, `cauldron open` can create one from an image or repository.

```sh
cauldron open shop pwd
```

This starts the environment if needed, prints its working directory and returns to the bundled terminal. For the example environment, expect `/workspaces/shop`. Use `cauldron open shop` to work in an interactive shell. Type `exit` to return to Cauldron's terminal.

`cauldron open` runs your command as soon as the dev container is available. Setup commands and services can still be starting when it returns. If a script depends on setup in an existing environment, run `cauldron project-start shop` first. It waits for the startup operation to finish. Continue only if it succeeds, and check that any service you need is accepting requests.

## Use container lists in scripts

To see which containers a script can manage, try either format in the terminal where the script will run.

```sh
docker ps -a --format '{{.Names}} {{.State}}'
docker ps -a --format json
```

Both commands include stopped containers visible to the current terminal. The first prints names and states without a heading. The second writes one JSON object per container, one per line.

## Choose an engine

Run `docker version` to check both ends of the connection. With the bundled client and the editor's engine, `Client` and `Server` both name Cauldron. A development image can supply its own Docker client. Run `/opt/cauldron/bin/cauldron version` there to call Cauldron's client directly.

By default the client uses `/var/run/docker.sock` inside Cauldron. To select another Docker engine, use `--host` or `DOCKER_HOST`. The client supports Unix sockets and plain TCP. Environment commands and Cauldron's [Compose](../using/compose.md) commands require Cauldron's engine. See the [command reference](../../cli/README.md) for other [differences from Docker](../../cli/README.md#docker-cli-compatibility).

---

[Automation](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
