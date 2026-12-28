from fastapi import FastAPI
from fastapi.responses import RedirectResponse

from app import tasks

app = FastAPI(title="Tasks")
app.include_router(tasks.router)


@app.get("/health")
def health() -> dict[str, bool]:
    return {"ok": True}


@app.get("/", include_in_schema=False)
def home() -> RedirectResponse:
    return RedirectResponse("/docs")
