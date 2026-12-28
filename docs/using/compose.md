# Running a Compose project

[Documentation](../README.md) / [Using Cauldron](README.md)

A Compose file describes the services an application needs. In the Gitea example the [container engine](../how-it-works/engine.md) starts two containers, one for the Git server and one for PostgreSQL. You can run them together as a stack, restart either service on its own or [add an editor and shell](#change-a-running-project) to the same project.

## Run Gitea with PostgreSQL

Use a [local build from source](../installation/README.md#from-a-source-checkout) or [open the editor from the Chrome extension](../installation/extension.md#open-the-editor). The static site has no Git or registry proxy. For Preview in the extension, [connect cauldron-bridge](../installation/bridge.md).

1. On the **Get started** screen, choose **Examples** under **Containers**. If you are editing a project, open **Containers** in the Activity Bar and choose **Show All Containers**. Above the list, select **More** > **Examples**.
2. Select **Review** beside **Gitea**. Cauldron fetches the [Docker Awesome Compose project](https://github.com/docker/awesome-compose/blob/master/gitea-postgres/compose.yaml) from GitHub without starting the services. You can also review WordPress or pgAdmin from this list.
3. Check **Name** (normally `gitea-postgres`), the images, ports and **Access**. Gitea publishes port `3000`. If another container uses that port, check the replacement Cauldron offers. If **Earlier data** appears, choose **Start empty** to keep this example separate.
4. Select **Run**. Cauldron saves any replacement ports in `compose.override.yaml` and pulls missing images from Docker Hub. In **Containers**, find the project by name and expand it if needed. Look for two service rows, `gitea` and `db`.

   ![Running services gitea and db under gitea-postgres, with port 3000 on the gitea row](../screenshots/compose.png)

5. Select the linked port on the `gitea` row to open [Preview](networking.md#open-preview). A running container can still be starting its server. If the setup form does not appear, check **Logs** on both rows and [check the listener and port](../troubleshooting.md#preview-does-not-open-the-app).

   ![Gitea’s Initial Configuration in Preview with PostgreSQL at db:5432](../screenshots/preview.png)

6. In **Initial Configuration**, check that **Database Type** is **PostgreSQL** and **Host** is `db:5432`. Set them if needed. For this local example, use the database name, user and password from the project's `compose.yaml`. To check them, open the project and choose **More** > **Edit compose.yaml**. You can stop at the form without submitting it.

Gitea reaches PostgreSQL by its [service name](../how-it-works/network.md#gossamer) on the project network. The database port stays internal. The `git_data` volume holds Gitea's files and `db_data` holds the database.

To skip the GitHub download, drop this repository's [`compose.yaml`](../../examples/gitea-postgres/compose.yaml) on **Containers** and select **Run** after review. The [example sources](../../examples/README.md#gitea-with-postgresql) identify the pinned version. **Examples** fetches the current upstream file.

## Run your own file

For a self-contained file, choose **Run Compose File** under **Containers** on the **Get started** screen or select **Paste…** beside it. If you are editing a project, choose **Show All Containers** in the **Containers** sidebar. Above the list, use **More** > **Open Compose File…** or **Paste Compose File…**. You can also drop a file on the list.

Before choosing or dropping a folder, [prepare a copy](environments.md#opening-existing-code) with only the files and `.env` values your builds and services should use.

If the file refers to a build folder or local files, drop the whole folder on **Containers** and choose **Only Run…**. Cauldron copies the project into a volume. Relative paths refer to this copy. Changes on your computer stay separate.

- Under **Missing files**, select **Choose Project Folder…** to supply the rest of a local project. For **Missing values**, enter the required variables. Values supplied here go into the project's `.env` file. Keep secrets out of version control. For a project that needs to request a saved value, see [`needs`](../cauldron-file.md#needs-for-variables-and-files).
- **Earlier data** appears when Cauldron finds volumes from an earlier project. Choose **Use it** to let this project read and change that data. **Start empty** keeps the earlier volumes separate.
- If only some services can start, the **Run** button shows how many. Check which services are waiting before continuing.

## Change a running project

Open the project from **Containers**. For a stack started with **Run** or **Only Run…**, choose **More** > **Edit compose.yaml** to change just the configuration. Save the file. Applying it can replace affected containers, so finish running jobs and [back up](saving.md#downloading-a-backup) files stored only in those containers first. Select **Apply** on the project page.

To work on the application, select **Open in Editor**. This adds a [development environment](environments.md) without restarting unchanged services. Your shell runs in its own container, so you can still inspect the database logs if Gitea exits. Run `docker compose logs --tail 4 db` in the project folder to see the last four lines.

In an open Compose file, **Start** brings up the services set to run automatically. Once they are running, **Apply Changes** updates them from the saved file. Use **Logs** or **Restart** above an individual running service to work on just that service.

## Stop or remove services

Save edits and finish jobs first. **Stop** on the project page stops the project's containers, including the development container if you added one. **Start** brings the project back. [On-demand services](../cauldron-file.md#on-demand-services) you started manually can stay stopped. Check their rows and select **Start** on each one you still need.

**Removing a container deletes its writable layer.** First [download files and folders](saving.md#downloading-files-and-folders) stored only in the containers or [download a backup](saving.md#downloading-a-backup). Copy any data you need from anonymous volumes (created without specifying a name) and from project files or volumes you plan to delete.

To remove just the services, choose **Remove…** above `services:` in the open Compose file and confirm with **Remove**. This runs `cauldron compose down`. It removes the service containers and unused project networks. The project files and named volumes stay.

For the whole project, choose **Show All Containers** in the **Containers** sidebar. Check which kind of project you have before using **More** > **Remove…** on its row.

- If you chose **Run** or **Only Run…** and never added a development environment, removal deletes the stack and Cauldron's copy of the project files, including your edits. Leave the option to permanently delete data volumes unchecked to keep the named volumes. For Gitea, this keeps the repositories and database.
- If you chose **Open in Editor** or opened the folder for development, **Remove…** opens a confirmation in **Space**. Both choices remove the development container, its tool cache, the service containers and project networks. They also remove containers started from the project terminal. **Unshared anonymous volumes can be lost with those containers.**

  Check **Permanently deleted** first. When available, **Save Copy…** starts one `.tar` download per listed volume. Wait for each download to finish and verify the files before closing the confirmation or removing anything.

  - **Remove Containers Only** keeps the project files and named data volumes.
  - **Remove** also deletes the project files and the project's data volumes.

See [Containers and volumes](containers.md) to inspect the remaining data, or use the [command line](../automation/cli.md) to manage services from a terminal.

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
