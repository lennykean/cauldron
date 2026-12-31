# Using Cauldron

[Documentation](../README.md)

You can use Cauldron to work on an application or just run containers. When your code needs tools or services, Cauldron groups them with your source files in an environment.

Open the **Containers** tab. On the **Get started** screen, choose where to begin.

- Under **Development**, create an environment or open existing code. Cauldron mounts your files in a development container with your tools. New terminals open there, and services such as a database can run alongside it.
- Under **Containers**, run a standalone container or start a Compose stack. A stack gets its own environment. You can add a development container later.

If you're already in an environment, choose **Show All Containers** in the **Containers** sidebar. This changes the view and leaves your shell where it was. Once the full list appears, look above it for the same actions.

On the hosted site, [Linux (built in)](environments.md#start-with-built-in-linux) needs no image download. For Docker Hub images, Preview and Git cloning by installation, see [Choose an installation](../installation/README.md#choose-an-installation).

## Working on an environment

The editor and new terminals share the environment's working directory. You can try that with a small script or bring your own application.

- For the [Node.js example](environments.md#creating-a-nodejs-environment), choose **Create Environment** > **Node.js** and name the environment `shop`. Then write and debug a [JavaScript file](editor.md) in it.
- To import a [local folder](environments.md#import-a-folder), choose **Open Folder** under **Development** or **More** > **Open Folder…** above the list. Cauldron copies the folder into an environment volume. Edits apply to that copy.
- In the extension or a full local build, you can also clone a [Git repository](environments.md#clone-a-repository). Choose **Clone Repository** under **Development** or paste the Git URL above the list.
- Install [VS Code extensions](editor.md#installing-vs-code-extensions) or reopen a [saved environment](environments.md#returning-to-an-environment).

## Running containers

| Task | Under Containers on Get started | Above the container list |
| --- | --- | --- |
| Run [nginx](containers.md#run-an-image-by-name) | **Run Container from Image** | **Run…** |
| Search for an [image](containers.md#pull-and-run-an-image) | **Browse Images** | **More** > **Pull Image…** |
| Run [Gitea with PostgreSQL](compose.md#run-gitea-with-postgresql) | **Paste…** beside **Run Compose File** | **More** > **Paste Compose File…** |
| Browse [examples from GitHub](compose.md#using-the-examples-gallery) in the extension or full local build | **Examples** | **More** > **Examples** |
| Run your own [Compose file](compose.md#run-your-own-file) | **Run Compose File** | **More** > **Open Compose File…** |

Select a linked port number to open the web app in [Preview](networking.md#open-preview), the editor's built-in web view (see [Preview requirements](../installation/README.md#choose-an-installation)).

Use the [Containers sidebar](containers.md) to inspect logs, images, volumes and networks. See [Ports and networking](networking.md) to connect services or reach a container from your computer.

In the [networking example](networking.md#send-a-request-between-two-containers), you'll start a web server and send it a request from another container by name. Both containers use the bundled terminal image.

## Settings and saved work

[Cauldron Settings](settings.md) controls variables, file mounts, environment access and resource limits. [Saving and restoring work](saving.md) covers suspension, backups and recovery. If an environment is missing, check its [original location](../troubleshooting.md#environments-are-missing) before restoring a backup.

See [Automation](../automation/README.md) for shell commands and coding agents, or [Troubleshooting](../troubleshooting.md) for startup and connection problems.

---

[Documentation](../README.md) | [Cauldron overview](../../README.md)
