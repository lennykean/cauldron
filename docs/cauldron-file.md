# `.cauldron` file reference

[Documentation](README.md) / [Technical reference](reference/README.md)

A [Compose file](using/compose.md) is enough to run an app and its database. Add a YAML file named `.cauldron` to the root of your source tree to describe the [development environment](using/environments.md) for working on that app. You can keep both files or put the services in `.cauldron` itself.

- [`dev`](#dev-container-settings) sets up the container where you edit files and run commands.
- [`needs`](#needs-for-variables-and-files) requests personal variables and files without putting credentials in the repository.
- [`start: on-demand`](#on-demand-services) lets you keep a service stopped until you need it.

Suppose you're working on a Node.js app that always needs a database, but you only want to run a mail catcher when you're testing email. Here's how you could describe that environment in `.cauldron`. The setup command assumes the root folder contains `package.json` and a matching `package-lock.json`.

```yaml
dev:
  image: node:26
  setup: npm ci

needs:
  env:
    POSTGRES_PASSWORD: Password for the development database

services:
  db:
    image: postgres:19-alpine
    environment:
      POSTGRES_PASSWORD: $POSTGRES_PASSWORD
  mail:
    image: axllent/mailpit
    start: on-demand
```

When you open the folder, Cauldron runs `npm ci` in the Node.js container. If `POSTGRES_PASSWORD` is missing, Cauldron asks for it before starting PostgreSQL. The `mail` container appears in the list ready to start when you want to inspect outgoing mail.

## Optional fields and configuration precedence

All fields are optional. To request a variable for an existing Compose service, you can supply just `needs`. The [Compose loader](../core/crates/compose/src/load/find.rs) reads `.cauldron` after the regular Compose file and its override, such as `compose.override.yaml`. It merges services by name, so the environment can change just one setting for a service defined in `compose.yaml`.

For a development environment, `dev` takes precedence over `devcontainer.json`. Without `dev`, Cauldron can use `devcontainer.json`. Its `dockerComposeFile` selects the services only when there is no `.cauldron` file. Otherwise Cauldron uses the Compose configuration in the source folder.

Cauldron's [tool detection code](../core/crates/environments/src/needs/mod.rs) checks service images and builds, or the Dockerfile if there are no services. It also looks at files such as `package.json` and `pyproject.toml` to identify missing tools. **Only Run…** skips the development container.

## `dev` container settings

Use Compose service fields such as `image`, `build`, `environment`, `ports` and `volumes` for the development container. Its setup and startup commands run in the source folder.

| Field | Effect |
|---|---|
| `setup` | Runs a command, a repository script or a sequence of commands once when the container is new. |
| `run` | Starts each command, such as `npm run dev`, in a separate terminal when the environment starts. For a single command, [Preview](using/networking.md#restart-an-app-from-preview) can offer **Run Startup Task** to run it again. |
| `depends_on` | Makes `setup` and `run` wait for the named services to be ready. The development container itself can start while it waits. |
| `features` | Adds [Dev Container Features](https://containers.dev/features) from a registry or local folders containing `install.sh`. Options follow `devcontainer.json`. |
| `feature_order` | Names features to install before the others. Features can also declare dependencies. |
| `working_dir` | Sets the absolute path of the source folder inside the container, for example `/go/src/example.com/shop`. The default is usually `/workspaces/NAME`. |
| `service` | Replaces a named Compose service with the development container. |

### Commands and features

Both `setup` and `run` accept named commands, for example `run: { web: npm run dev, api: npm run api }`. Cauldron leaves variables such as `${VERSION}` unexpanded in `setup`, `run` and `needs`. The shell can expand them when running a command.

An explicit `setup` replaces inferred setup such as `npm ci`. Use `setup: []` to disable it. If a command fails, Cauldron opens the environment, reports the failure and skips later steps. The next attempt resumes at the failed command.

A feature can specify options or just a version, as in `features: { ghcr.io/devcontainers/features/node:1: "22", ./tools: {} }`. Check the names on the environment page. Their installation scripts run as root while building the image.

### Reusing a service and mounting the source folder

By default `dev` runs alongside the Compose services. Use `extends: api` to reuse settings while leaving `api` running. The development container omits the service command, ports, `expose`, labels and health check. Cauldron reports settings that have no effect in `dev`, including `command` (use `run`) and `networks` (the container joins the Compose networks).

Use `service: app` if the Compose file already defines a container for development. The development container takes its place, reuses its image, variables and volumes, and answers to `app` on the network. Set `run` for the desired command. If `app` used `network_mode: service:db`, Cauldron has `db` join the development container's network instead. The two still share `localhost`, and your shell can run while the database is down.

To mount the source folder at a second path such as `/app`, use `volumes: ['.:/app']`. Changes to `working_dir` take effect when you rebuild the [development container](using/environments.md#rebuilding-a-development-container). If you opened a subfolder of a repository, Cauldron keeps the usual location and reports the exception.

## `needs` for variables and files

Use `needs` to tell Cauldron what to ask for when someone opens the environment. For example, an app can request an optional error reporting address, set a default log level and ask to read a folder for deployment.

List variables under `env` and paths in [Cauldron Home](using/settings.md#binding-a-file-or-folder) under `files`. A short description or the long form's `why` appears in the access request. Write the reason here and keep secret values out of the file.

```yaml
needs:
  env:
    SENTRY_DSN:
      why: Reports errors from your own tests
      optional: true
    LOG_LEVEL:
      why: How much the API writes
      default: info
  files:
    ~/.config/gcloud:
      why: To deploy
      to: /home/node/.config/gcloud
```

The development container receives approved variables, as do services that reference them. A value supplied in the environment's `.env` file can satisfy a request. A `default` supplies a fallback, such as `info` for `LOG_LEVEL`. Keep secrets out of `build.args`. Builds do not receive the personal values from `needs`, but they can receive values from `.env`.

For files, `~` in the source path refers to Cauldron Home. At the destination it means the container user's home. Set `to` to change the destination. Access is read-only unless you request `write: true` and receive approval. If `needs.files` and the volumes of `dev.service` specify the same destination, both must name the same source and access mode. Cauldron mounts the file once.

### Responding to a request

Cauldron groups missing requirements into one request. The files can open and images can build while you decide. Services missing required items and the `run` commands wait. Check each path and the requested access before granting it. Programs in an environment can copy anything they can read, including keys in a folder such as `~/.ssh`.

- The approval button names the environment, for example **Give to shop**. Choose an offered value or supply a new one. [Logins and Secrets](logins.md) keeps the answer. A different environment requesting the same name needs its own approval for private values.
- **Start Without** leaves unspecified variables unset and files unmounted. Cauldron remembers which requirements you skipped. A service may still fail if it needs one.
- **Not Now** leaves affected services stopped. Starting one prompts again.
- `optional: true` never triggers a prompt by itself. To supply optional or skipped items later, open the environment's **Access…** and choose **Give…**, or check [Environment requests](using/settings.md#checking-environment-access).

If the file changes, Cauldron asks for any new requirements that existing [access rules](logins.md#credential-storage-and-access-rules) do not cover. In the environment terminal, `docker compose up` uses approved items, omits skipped ones and reports missing requirements without prompting. If a script opens the environment without an editor to answer the request, Cauldron reports all missing requirements and starts nothing by default. See [environment operations](docker-api.md#environments).

## On-demand `services`

Cauldron creates and lists containers for services marked `start: on-demand`. The mail catcher in the example stays stopped until you select **Start** on its row or run `cauldron start mail` in a terminal. An incoming connection does not start it. If several containers match the service name, use the full container name, for example `cauldron start shop-mail-1`.

Compose starts an on-demand dependency automatically when a service waits for it with `depends_on` and the condition `service_healthy` or `service_completed_successfully`. A plain `depends_on` list or a `service_started` condition alone leaves the dependency stopped.

In the [web app template](../templates/web-app/compose.yaml), `web` waits for `api` to pass its health check, and `api` waits for `migrate` to finish successfully. Running `docker compose up --build web` in the environment terminal starts all three.

After an [environment restart](using/compose.md#stop-or-remove-services), check the service rows. You may need to start a service such as `mail` again.

## Create a `.cauldron` file

Write the file by hand. The web app template pairs [`.cauldron`](../templates/web-app/.cauldron) with [`compose.yaml`](../templates/web-app/compose.yaml). It starts the database and runs the development server in `dev`. You can start `web` separately to run the production app. Put editor extension recommendations in `.vscode/extensions.json`.

To create an environment from a folder, use [Open Folder](using/environments.md) in the editor. For an existing environment named `shop`, run `cauldron open shop` in the [bundled terminal](automation/cli.md) to open a shell. Use `cauldron compose up` to start [Compose services](using/compose.md). The CLI has no `cauldron up` command.

## Bookmark an existing environment

On the web, bookmark the environment's address. For example, `?project=shop` opens the existing `shop` environment on the same site in the same browser profile.

## Configuration reference

The [Cauldron schema](../core/crates/compose/schema/cauldron.json) defines the extra fields alongside the [Compose schema](../core/crates/compose/schema/compose-spec.json). See [configuration precedence](#optional-fields-and-configuration-precedence) for how Cauldron selects a development container and [environment access](using/settings.md#checking-environment-access) for how to grant requested files and variables.

---

[Technical reference](reference/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
