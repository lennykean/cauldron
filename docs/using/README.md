# Using Cauldron

[Documentation](../README.md)

On the first visit, the **Containers** tab shows **Get started**. Use the **Development** section to work on code and the **Containers** section to run services. From a project, select **Show All Containers** in the **Containers** sidebar to open the full list.

The static site runs the bundled terminal in the [quick start](../quick-start.md) and the [volume example](containers.md#run-a-container-and-keep-a-file). It omits the registry and Git proxies. To pull missing images from Docker Hub or fetch the Gitea example from GitHub, [open the Chrome extension's editor](../installation/extension.md#open-the-editor) or use a [full local build](../installation/README.md#from-a-source-checkout).

## Working on a project

A [development environment](environments.md) gives the editor and new terminals the same project folder. A service such as a database can restart while you keep working.

- To [create `shop`](environments.md#creating-a-nodejs-project), choose **Node.js** under **Development** or **Create Environment** > **Node.js** above the list. Then [edit, run and debug `sum.js`](editor.md).
- To [open existing code](environments.md#opening-existing-code), choose **Open Folder** or **Clone Repository** under **Development**. Above the list, use **More** > **Open Folder…** or paste a Git URL in the field. Cauldron copies an imported folder into a project volume. Edits apply to that copy.
- [Install VS Code extensions](editor.md#installing-vs-code-extensions) or [reopen a project](environments.md#returning-to-a-project).

## Running containers

| Task | Under **Containers** on first visit | Above the list |
| --- | --- | --- |
| [Run nginx](containers.md#pull-and-run-an-image) | **Run Container from Image** | **Run…** |
| [Search for an image](containers.md#pull-and-run-an-image) | **Browse Images** | **More** > **Pull Image…** |
| [Run Gitea with PostgreSQL](compose.md#run-gitea-with-postgresql) | **Examples** | **More** > **Examples** |
| [Run your own Compose file](compose.md#run-your-own-file) | **Run Compose File** | **More** > **Open Compose File…** |

On the static site and in the Chrome extension, [connect the bridge](../installation/bridge.md) before opening Preview. A full local build can preview an app through the page server. Select a linked port to [open Preview](networking.md#open-preview).

Use the [Containers sidebar](containers.md) to inspect logs, images, volumes and networks. See [Ports and networking](networking.md) to connect services or reach a container from your computer.

## Settings and saved work

[Cauldron Settings](settings.md) controls variables, file mounts, project access and resource limits. [Saving and restoring work](saving.md) covers suspension, backups and recovery. If a project is missing, [check its original location](../troubleshooting.md#projects-are-missing) before restoring a backup.

See [Automation](../automation/README.md) for shell commands and coding agents, or [Troubleshooting](../troubleshooting.md) for startup and connection problems.

---

[Documentation](../README.md) | [Cauldron overview](../../README.md)
