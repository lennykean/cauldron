from collections.abc import Iterator
from typing import Annotated

from fastapi import Depends
from sqlalchemy import create_engine
from sqlalchemy.orm import DeclarativeBase, Session

from app.config import settings

# With `debug`, it prints every query.
engine = create_engine(settings.database_url, echo=settings.log_level == "debug")


class Base(DeclarativeBase):
    pass


def open_session() -> Iterator[Session]:
    with Session(engine) as session:
        yield session


Database = Annotated[Session, Depends(open_session)]
