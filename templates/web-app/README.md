# Web app

A task list with a React front end, a Node.js API and Postgres.

| Path | Purpose |
|---|---|
| `web` | The front end, with [React](https://react.dev) and [Vite](https://vite.dev) |
| `api` | The API, with [Hono](https://hono.dev) and [Postgres.js](https://github.com/porsager/postgres). Node.js runs the TypeScript files as they are |
| `api/migrations` | The tables of the database, as SQL |
| `.devcontainer` | VS Code dev container and its Postgres service |
| `.cauldron` | Browser workspace setup that starts `db` from `compose.yaml`. [Set a custom password](#run-it-as-in-production) before opening the project if needed |

## Work on it

Open the folder in its dev container. Setup installs dependencies, applies migrations and starts Vite and the API. Both pick up saved changes.

Vite listens on port `5173`. In a browser workspace, select its port under **Ports** to open Preview. With the same port forwarded to your computer, open <http://localhost:5173>.

| Command | What it does |
|---|---|
| `npm run dev` | Starts the front end and the API if you stopped them |
| `npm test` | Tests the API in a temporary Postgres schema |
| `npm run check` | Checks the types |
| `npm run migrate` | Runs the new files in `api/migrations` |

Select **API** in **Run and Debug** and press F5 to attach to the running API.

## Run it as in production

To override the defaults, copy `.env.example` to `.env` in the project root. Git ignores `.env`. Edit `APP_PORT` there to change the published web port.

Set `POSTGRES_PASSWORD` only in `.env` before Postgres initializes the `db` volume. Use a generated URL-safe value because Compose inserts it directly into `DATABASE_URL`. Editing `.env` does not change the password of the `app` role in an existing database.

Docker Compose needs only `.env` for these overrides. VS Code's dev container uses fixed settings in `.devcontainer/compose.yaml`.

If your browser workspace uses `.cauldron`, a custom password also requires updating its `DATABASE_URL`. Copy the URL from `compose.yaml` with the `${POSTGRES_PASSWORD:-app}` reference intact.

From the project root, request `web` explicitly so the on-demand services start.

```sh
docker compose up --build web
```

nginx serves the built front end and forwards `/api/` requests to the API. Open the published port in Preview or, with local Docker and the default port, visit <http://localhost:8080>.
