# Python API

A task API with [FastAPI](https://fastapi.tiangolo.com) and Postgres.

| Path | Purpose |
|---|---|
| `app` | `tasks.py` defines the task table and API routes with [SQLAlchemy](https://docs.sqlalchemy.org) and [Pydantic](https://docs.pydantic.dev) |
| `migrations` | Database migrations with [Alembic](https://alembic.sqlalchemy.org) |
| `tests` | API tests in a temporary Postgres schema |
| `.devcontainer` | VS Code dev container and its Postgres service |

## Work on it

Open the folder in its dev container. Setup installs dependencies, applies migrations and starts Uvicorn with automatic reload.

The API listens on port `8000`. In a browser workspace, select its port under **Ports** to open Preview. With the same port forwarded to your computer, open <http://localhost:8000>. The root path redirects to `/docs`, where you can try requests.

[uv](https://docs.astral.sh/uv) manages the packages and runs the tools.

| Command | What it does |
|---|---|
| `uv run uvicorn app.main:app --reload --host 0.0.0.0` | Starts the API if you stopped it |
| `uv run pytest` | Runs the tests |
| `uv run ruff check --fix && uv run ruff format` | Applies lint fixes and formats the code |
| `uv run alembic revision --autogenerate -m "Add a due date"` | Generates a migration from model changes |
| `uv run alembic upgrade head` | Brings the database up to date |
| `uv add NAME` | Adds a package |

Select **API** in **Run and Debug** and press F5 to start a second API server on port `8001` with the debugger.

## Run it as in production

This example uses the default development password. If Compose reuses the development `db` volume, `POSTGRES_PASSWORD` must match the `app` role's current password. Editing `.env` cannot change the stored password or the dev container's fixed `DATABASE_URL`.

If port `8000` is busy, set `API_PORT` to an unused port in `.env` before starting Compose. Create `.env` from `.env.example` in the project root if needed.

Run Compose from the project root.

```sh
docker compose up --build
```

Open the published port in Preview or on the Docker host. With local Docker, the default address is the same as in development.
