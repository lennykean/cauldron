from collections.abc import Iterator
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.schema import CreateSchema, DropSchema

from app.config import settings
from app.database import Base, open_session
from app.main import app


@pytest.fixture
def client() -> Iterator[TestClient]:
    """The app with an empty schema of its own, so that tests never touch the data of the app."""
    schema = f"test_{uuid4().hex[:8]}"
    engine = create_engine(settings.database_url, execution_options={"schema_translate_map": {None: schema}})
    with engine.begin() as connection:
        connection.execute(CreateSchema(schema))
        Base.metadata.create_all(connection)

    def open_test_session() -> Iterator[Session]:
        with Session(engine) as session:
            yield session

    app.dependency_overrides[open_session] = open_test_session
    yield TestClient(app)
    app.dependency_overrides.clear()

    with engine.begin() as connection:
        connection.execute(DropSchema(schema, cascade=True))
    engine.dispose()
