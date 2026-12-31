# Web app

This sample lets you add tasks in a React app and store them in Postgres through a Node.js API. Open it for development to see changes as you save. The Compose build below serves the finished app through nginx.

| Path | Purpose |
|---|---|
| `web` | The front end, with [React](https://react.dev) and [Vite](https://vite.dev) |
| `api` | The API, with [Hono](https://hono.dev) and [Postgres.js](https://github.com/porsager/postgres). Node.js runs the TypeScript files as they are |
| `api/migrations` | The tables of the database, as SQL |
| `.devcontainer` | VS Code dev container and its Postgres service |
| `.cauldron` | Development environment setup that starts `db` from `compose.yaml`. Set a [custom password](#run-it-as-in-production) before opening the environment if needed |

## Work on it

To check that the front end, API and database work together, add a task and see whether it's still there when you reload the page.

Open this folder in its development container. Wait for setup to install dependencies, apply database migrations and start Vite and the API.

Vite listens on port `5173`. If your editor offers Preview, select Vite's port under **Containers** > **Ports**. With the same port forwarded to your computer, open <http://localhost:5173>.

On the **Tasks** page, enter `Buy coffee` and select **Add**. Reload the page. The app should fetch the saved task from the API and display it again.

To try a front-end change, edit the `Tasks` heading in `web/src/App.tsx` and save. Vite updates the heading in the running app. The API also picks up saved changes.

### Development commands

Run these commands in the development container's terminal as needed. Setup has already started the front end and API.

| Command | What it does |
|---|---|
| `npm run dev` | Starts the front end and the API if you stopped them |
| `npm test` | Tests the API in a temporary Postgres schema |
| `npm run check` | Checks the types |
| `npm run migrate` | Runs the new files in `api/migrations` |

Select **API** in **Run and Debug** and press F5 to attach to the running API.

## Run it as in production

The Compose build serves the compiled front end through nginx and forwards API requests to the Node.js service. The default web port is `8080`.

To override the defaults, copy `.env.example` to `.env` in the project root. Git ignores `.env`. Edit `APP_PORT` there to change the published web port.

Set `POSTGRES_PASSWORD` only in `.env` before Postgres initializes the `db` volume. Use a generated URL-safe value because Compose inserts it directly into `DATABASE_URL`. Editing `.env` does not change the password of the `app` role in an existing database.

Docker Compose needs only `.env` for these overrides. VS Code's dev container uses fixed settings in `.devcontainer/compose.yaml`.

If your development environment uses `.cauldron`, a custom password also requires updating its `DATABASE_URL`. Copy the URL from `compose.yaml` with the `${POSTGRES_PASSWORD:-app}` reference intact.

From the project root, request `web` explicitly so the on-demand services start.

```sh
docker compose up --build web
```

Open the published port in Preview or, with local Docker and the default port, visit <http://localhost:8080>. Look for the task list.
