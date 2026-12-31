# Running a Compose project

[Documentation](../README.md) / [Using Cauldron](README.md)

Docker Compose calls a multi-service stack a project; Cauldron manages the services in a Compose file together as an environment. You can start, stop or remove them as a group, or expand the environment in **Containers** to see each service's logs and open its terminal.

Run your own [Compose file](#run-your-own-file) or try the Gitea example. Cauldron starts just the services. If you want to work on the code later, choose [Open in Editor](#change-a-running-compose-stack) to add a development container alongside them.

## Run Gitea with PostgreSQL

Gitea is a Git server with a web interface. In this example, Gitea keeps the repository files in one volume and records details such as the repository name in a PostgreSQL database on another.

You'll create a repository through the web interface, restart both services and look up the repository by name in PostgreSQL. Use a fresh environment and disposable data because the [sample Compose file](../../examples/gitea-postgres/compose.yaml) contains public passwords.

This walkthrough uses Docker Hub and Preview; see [installation requirements](../installation/README.md#choose-an-installation). If you are switching from the hosted site to the browser extension with the bridge already running, reconnect it with the extension's [bridge command](../installation/bridge.md#switch-between-the-site-and-the-extension).

### Start the two services

The [example Compose file](../../examples/gitea-postgres/compose.yaml) names the services `gitea` and `db`. Only `gitea` needs a published port. Gitea can reach `db` directly on their shared network inside Cauldron.

1. Copy the contents of the file. Open **Containers**. If you're in an environment, choose **Show All Containers** in the sidebar.
   - On **Get started**, choose **Paste…** beside **Run Compose File**.
   - Above the full container list, choose **More** > **Paste Compose File…**.
2. Paste the YAML into the text box. Enter an unused **Name** such as `gitea-postgres`. If you see **Earlier data**, choose **Start empty**. Review the images, ports and **Access**. Look for port `3000` on `gitea`. If Cauldron offers a replacement, note the new outside port.
3. Select **Run**. Cauldron pulls the images from Docker Hub. Expand your environment in **Containers** and look for two running services, `gitea` and `db`.

### Create a repository in Gitea

Select the linked port on the `gitea` row to open [Preview](networking.md#open-preview). If the setup form doesn't appear, check the [published port](../troubleshooting.md#preview-does-not-open-the-app) and the **Logs** for both services.

![Gitea's Initial Configuration in Preview with PostgreSQL at db:5432](../screenshots/preview.png)

In **Initial Configuration**, Gitea needs two addresses. It connects to PostgreSQL at `db:5432` using the [service name](../how-it-works/network.md#gossamer) from the Compose file. You reach Gitea at the address shown in Preview. If Cauldron changed the outside port, use that number in the base URL and leave both internal ports alone.

Check the settings below and fill in any missing values.

| Setting | Value |
| --- | --- |
| Database type | PostgreSQL |
| Host | `db:5432` |
| Database name, user and password | `gitea` for each |
| HTTP listening port | `3000` |
| Base URL | The address in Preview, usually `http://localhost:3000/` |

1. Expand the administrator account settings. Enter a test username, email address and a new password for this local instance. Select **Install Gitea**.
2. Sign in with that account if prompted. From Gitea's **+** menu, create a repository named `first-repo`. You can leave it empty. Wait for its page to open.

### Check what survived a restart

1. In **Containers**, choose **Restart** on the `db` row, then open its **Logs**. On narrow rows these actions are under **More**. Earlier messages stay in the log, so look for a new `ready to accept connections` message after the latest **Started** marker.
2. Restart `gitea` and wait for it to finish starting. Reopen Gitea from its linked port, sign in if needed and open `first-repo` again.
3. You can now check the same repository from the database side. On the `db` row, select **Terminal**. Run this read-only query in the PostgreSQL container.

   ```sh
   psql -U gitea -d gitea -Atc "SELECT name FROM repository WHERE name = 'first-repo'"
   ```

The query should print `first-repo`. You created the repository through Gitea and read its name back from PostgreSQL.

In the **Containers** sidebar, expand **Volumes** and look for the two names that start with your environment name. For `gitea-postgres`, PostgreSQL stores its database in `gitea-postgres_db_data` and Gitea stores its files in `gitea-postgres_git_data`.

When you're done, use the [environment controls](#stop-or-remove-services) to stop the services or remove the example.

### Using the Examples gallery

The Examples gallery loads Compose files from GitHub. On the hosted site, the bridge can pull images but can't load the gallery. Paste the [sample Compose file](../../examples/gitea-postgres/compose.yaml) directly.

In the browser extension or a full local build, choose **Examples** on **Get started** or **More** > **Examples** above the container list. Select **Review** beside **Gitea** to fetch the current [Docker Awesome Compose example](https://github.com/docker/awesome-compose/blob/master/gitea-postgres/compose.yaml) without starting it. Its settings can differ from the [sample Compose file](../../examples/gitea-postgres/compose.yaml) used here.

## Run your own file

If all you need is the Compose file, you can paste it directly into Cauldron. If it refers to local files, such as a Dockerfile or a directory to mount, give Cauldron the whole folder so it can resolve those paths. For Docker Hub images, see [installation requirements](../installation/README.md#choose-an-installation).

For a self-contained file, choose **Run Compose File** under **Containers** on the **Get started** screen or select **Paste…** beside it. If you are editing an environment, choose **Show All Containers** in the **Containers** sidebar. Above the list, use **More** > **Open Compose File…** or **Paste Compose File…**. You can also drop a file on the list.

Before importing a [local folder](environments.md#opening-existing-code), make a copy with only the files and `.env` values your builds and services should use. Drop it on **Containers** and choose **Only Run…**. Cauldron copies the folder into a volume. Relative paths refer to this copy. Changes on your computer stay separate.

Before you start the services, Cauldron gives you a chance to supply missing files or settings and decide whether to reuse data.

- Under **Missing files**, select **Choose Project Folder…** to supply the rest of the source folder. For **Missing values**, enter the required variables. Cauldron writes those values to the copy's `.env` file. Keep secrets out of version control. To request a saved value, see [`needs`](../cauldron-file.md#needs-for-variables-and-files).
- **Earlier data** appears if Cauldron finds volumes from an earlier environment. Choose **Use it** to let the new environment read and change that data. **Start empty** keeps the earlier volumes separate.
- If only some services can start, the **Run** button shows how many. Check which services are waiting before continuing.

Review the environment name, services, ports and **Access**. Select **Run**. In **Containers**, find the environment by name and expand it if needed. Check the status of each service you expected to start. If a server exits unexpectedly, open **Logs** on its row.

## Change a running Compose stack

Open the environment from **Containers**. For a stack started with **Run** or **Only Run…**, choose **More** > **Edit compose.yaml** to change just the configuration. Save the file. Applying it can replace affected containers, so finish running jobs and make a [backup](saving.md#downloading-a-backup) of files stored only in those containers first. Select **Apply** on the environment page.

To work on the application, select **Open in Editor**. This adds a [development container](environments.md) without restarting unchanged services. Your shell runs in its own container, so it stays open even when a service exits.

For example, in the [Gitea walkthrough](#run-gitea-with-postgresql), the PostgreSQL service is named `db`. Running `docker compose logs --tail 4 db` in the environment terminal from the folder containing the Compose file shows its last four log lines. For your own stack, replace `db` with a service name from your Compose file.

In an open Compose file, **Start** brings up the services set to run automatically. Once they are running, **Apply Changes** updates them from the saved file. Use **Logs** or **Restart** above an individual running service to work on just that service.

## Stop or remove services

Save edits and finish jobs first. **Stop** on the environment page stops the environment's containers, including the development container if you added one. **Start** brings the environment back. [On-demand services](../cauldron-file.md#on-demand-services) you started manually can stay stopped. Check their rows and select **Start** on each one you still need.

**Removing a container deletes its writable layer.** First download any [files and folders](saving.md#downloading-files-and-folders) stored only in the containers or save a [backup](saving.md#downloading-a-backup). Copy any data you need from anonymous volumes (created without specifying a name) and from source files or volumes you plan to delete.

To remove just the services, choose **Remove…** above `services:` in the open Compose file and confirm with **Remove**. This runs `cauldron compose down`. It removes the service containers and unused Compose networks. The source files and named volumes stay.

To remove the whole environment, choose **Show All Containers** in the **Containers** sidebar. Check whether the environment has a development container before using **More** > **Remove…** on its row.

- If you chose **Run** or **Only Run…** and never added a development container, removal deletes the stack and Cauldron's copy of the source files, including your edits. Leave the option to permanently delete data volumes unchecked to keep the named volumes. For Gitea, this keeps the repositories and database.
- If you chose **Open in Editor** or opened the folder for development, **Remove…** opens a confirmation in **Space**. Both choices remove the development container, its tool cache, the service containers and environment networks. They also remove containers started from the development container's terminal. **Unshared anonymous volumes can be lost with those containers.**

  Check **Permanently deleted** first. When available, **Save Copy…** starts one `.tar` download per listed volume. Wait for each download to finish and verify the files before closing the confirmation or removing anything.

  - **Remove Containers Only** keeps the source files and named data volumes.
  - **Remove** also deletes the source files and the environment's data volumes.

See [Containers and volumes](containers.md) to inspect the remaining data, or use the [command line](../automation/cli.md) to manage services from a terminal.

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
