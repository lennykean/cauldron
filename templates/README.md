# Dev environment templates

These sample applications let you try a complete development environment in Cauldron. Pick a folder from a local copy of this repository. You'll open the folder in the editor, let Cauldron install the dependencies and view the running app in Preview.

| Folder | What it is |
|---|---|
| [`web-app`](web-app) | A front end with React and Vite, an API in Node.js, and Postgres |
| [`python-api`](python-api) | An API with FastAPI, SQLAlchemy and Postgres |
| [`static-site`](static-site) | HTML, CSS and TypeScript, with Vite |

## Open a sample

On the hosted site, connect the [bridge](../docs/installation/bridge.md) to download images from Docker Hub and open Preview. The [browser extension](../docs/installation/extension.md#open-the-editor) needs the bridge for Preview only. A [full local build](../docs/installation/README.md#from-a-source-checkout) can do both on its own.

1. On **Get started**, select **Open Folder** under **Development**. Above an existing container list, choose **More** > **Open Folder…**.
2. Choose the sample folder itself, such as `templates/web-app`. Cauldron copies it into a new [development environment](../docs/using/environments.md#opening-existing-code) and runs the setup commands.
3. When setup finishes, select the linked port in **Containers** to open [Preview](../docs/using/networking.md#open-preview). Each sample's README suggests a change you can make to see the app update.

To open the app in a separate tab, use **Open in Browser** in Preview. Cauldron translates the displayed `localhost` address into the local server’s preview address. If the bridge has opened the outside port for this container, the button reads **Open localhost:5173** (or the actual port number). A template's `localhost` link works on your computer only when the bridge has opened that port for the app.

If you want an empty folder for your own code, use [Create Environment](../docs/using/environments.md#creating-a-nodejs-environment). The [Linux (built in)](../docs/using/environments.md#start-with-built-in-linux) option needs no image download.

## How the app starts

The `web-app` sample runs its development server on port `5173` inside the container, with PostgreSQL alongside it. Its [`.cauldron`](web-app/.cauldron) file runs `npm ci` and the database migration before `npm run dev`. The [configuration reference](../docs/cauldron-file.md) explains how it combines with `compose.yaml`.

To use the same project in VS Code with Docker, open the folder in its dev container.

## Template requirements

- Keep each project small, current and usable on its own, without references to Cauldron in the app or instructions. Its README travels with the copied folder.
- Use small images such as `-slim` or `-alpine` and limit dependencies to keep downloads and setup short.
- In `.devcontainer/devcontainer.json`, use `postCreateCommand` for installation and `postAttachCommand` to start the app. Under `customizations.codespaces`, set `openFiles` to the first file to edit. Put something the user can see in the running app near the top of that file.
- Keep the folder names and images in [`templates.json`](templates.json) in sync with the dev container files. The [language menu](../core/crates/environments/src/templates.rs) offers empty environments separately.

## Validate the templates

After changing a template, start at the repository root. This command checks that the template list matches the folders, images and dev container files.

```sh
node templates/check.ts
```

The [check](check.ts) also reports missing files, symlinks and leftover files. To verify that each app starts successfully, test it in Docker and in Cauldron.

| Platform | Check |
|---|---|
| Docker | `npx @devcontainers/cli up --workspace-folder templates/web-app`, on a copy, because it writes into the folder |
| Cauldron | `node tests/story/run.ts` exercises [`web-app`](../tests/story/day.ts). Open the other folders separately and check the result against each README. |
