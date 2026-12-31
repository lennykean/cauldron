# Python API

This sample runs a task API with [FastAPI](https://fastapi.tiangolo.com) and Postgres. Open it for development to try requests in the interactive API docs. Use the Compose build below to run the packaged app.

| Path | Purpose |
|---|---|
| `app` | `tasks.py` defines the task table and API routes with [SQLAlchemy](https://docs.sqlalchemy.org) and [Pydantic](https://docs.pydantic.dev) |
| `migrations` | Database migrations with [Alembic](https://alembic.sqlalchemy.org) |
| `tests` | API tests in a temporary Postgres schema |
| `.devcontainer` | VS Code dev container and its Postgres service |

## Work on it

To see how the API saves data, create a task and fetch it again using the interactive API docs.

Open this folder in its development container. Setup installs dependencies, applies database migrations and starts Uvicorn on port `8000`. Once it's running, select that port under **Containers** > **Ports** if your editor offers Preview. If the port is forwarded to your computer, you can open <http://localhost:8000>. The root path redirects to `/docs`.

1. Expand `POST /tasks`, choose **Try it out** and replace the request body with `{"title": "Buy coffee"}`.
2. Select **Execute**. Look for a `201` response containing the new task and its ID.
3. Expand `GET /tasks`, select **Try it out** and then **Execute**. The list should contain the same task.

To change a route, edit `app/tasks.py`. Uvicorn reloads the API when you save. You can repeat the request to check your change.

### Development commands

Run these [uv](https://docs.astral.sh/uv) commands in the development container's terminal as needed. Setup has already started the API.

| Command | What it does |
|---|---|
| `uv run uvicorn app.main:app --reload --host 0.0.0.0` | Starts the API if you stopped it |
| `uv run pytest` | Runs the tests |
| `uv run ruff check --fix && uv run ruff format` | Applies lint fixes and formats the code |
| `uv run alembic revision --autogenerate -m "Add a due date"` | Generates a migration from model changes |
| `uv run alembic upgrade head` | Brings the database up to date |
| `uv add NAME` | Adds a package. Replace `NAME` with the package name. |

Select **API** in **Run and Debug** and press F5 to start a second API server on port `8001` with the debugger.

## Run it as in production

The Compose build packages the API and runs it alongside Postgres. You can try it with the default development password and an unused port `8000`.

If Compose reuses the development `db` volume, `POSTGRES_PASSWORD` must match the `app` role's current password. Editing `.env` cannot change the stored password or the dev container's fixed `DATABASE_URL`.

If port `8000` is busy, set `API_PORT` to an unused port in `.env` before starting Compose. Create `.env` from `.env.example` in the project root if needed.

Run Compose from the project root.

```sh
docker compose up --build
```

Open the published port in Preview or on the Docker host. With local Docker, the default address is the same as in development.
