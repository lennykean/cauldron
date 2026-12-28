# Dev environment templates

If you need to download the template's images, use a [full local build](../docs/installation/README.md#from-a-source-checkout) or [open the editor from the Chrome extension](../docs/installation/extension.md#open-the-editor). The static site lacks a registry proxy even with the bridge connected. Setup also needs to download packages.

On **Get started**, select **Open Folder** under **Development**. Above an existing container list, choose **More** > **Open Folder…**. Select one of the folders below. Cauldron copies it into a new [dev environment](../docs/using/environments.md#opening-existing-code). For an empty project, use [**Create Environment**](../docs/using/environments.md#creating-a-nodejs-project).

When setup finishes, select the linked port in **Containers** to open [Preview](../docs/using/networking.md#open-preview). A full local build can show Preview with the bridge off. In the Chrome extension or on a static site, Preview requires a [connected bridge](../docs/installation/bridge.md).

To open the app in a browser tab, use **Open in Browser** in Preview. Cauldron translates the displayed `localhost` address into the local server’s preview address. If the bridge has opened the outside port for this container, the button reads **Open localhost:5173** (or the actual port number). A template's `localhost` link works on your computer only when the bridge has opened that particular port for the app.

| Folder | What it is |
|---|---|
| [`web-app`](web-app) | A front end with React and Vite, an API in Node.js, and Postgres |
| [`python-api`](python-api) | An API with FastAPI, SQLAlchemy and Postgres |
| [`static-site`](static-site) | HTML, CSS and TypeScript, with Vite |

For example, `web-app` runs its development server on port `5173` inside the container, with PostgreSQL alongside it. Its [`.cauldron`](web-app/.cauldron) file runs `npm ci` and the database migration before `npm run dev`. The [configuration reference](../docs/cauldron-file.md) explains how it combines with `compose.yaml`.

To use the same project in VS Code with Docker, open the folder in its dev container.

## Template requirements

- Keep each project small, current and usable on its own, without references to Cauldron in the app or instructions. Its README travels with the copied folder.
- Use small images such as `-slim` or `-alpine` and limit dependencies to keep downloads and setup short.
- In `.devcontainer/devcontainer.json`, use `postCreateCommand` for installation and `postAttachCommand` to start the app. Under `customizations.codespaces`, set `openFiles` to the first file to edit. Put something the user can see in the running app near the top of that file.
- Keep the folder names and images in [`templates.json`](templates.json) in sync with the dev container files. The [language menu](../core/crates/environments/src/templates.rs) offers empty projects separately.

## Validate the templates

```sh
node templates/check.ts
```

The [check](check.ts) compares the template list and images with the folders and dev container files. It also checks for missing files, symlinks and leftover files. Verify each template in both Docker and Cauldron.

| Platform | Check |
|---|---|
| Docker | `npx @devcontainers/cli up --workspace-folder templates/web-app`, on a copy, because it writes into the folder |
| Cauldron | `node tests/story/run.ts` exercises [`web-app`](../tests/story/day.ts). Open the other folders separately and check the result against each README. |
