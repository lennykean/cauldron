from collections.abc import Sequence
from typing import Annotated

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy import String, false, select
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base, Database

Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class Task(Base):
    __tablename__ = "tasks"

    id: Mapped[int] = mapped_column(primary_key=True)
    title: Mapped[str] = mapped_column(String(200))
    done: Mapped[bool] = mapped_column(server_default=false())


class NewTask(BaseModel):
    title: Title


class TaskChanges(BaseModel):
    title: Title = ""
    done: bool = False


class TaskDetails(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    title: str
    done: bool


router = APIRouter(prefix="/tasks", tags=["Tasks"])


@router.get("", response_model=list[TaskDetails])
def list_tasks(database: Database) -> Sequence[Task]:
    return database.scalars(select(Task).order_by(Task.id)).all()


@router.post("", response_model=TaskDetails, status_code=201)
def create_task(new: NewTask, database: Database) -> Task:
    task = Task(title=new.title)
    database.add(task)
    database.commit()
    return task


@router.patch("/{task_id}", response_model=TaskDetails)
def change_task(task_id: int, changes: TaskChanges, database: Database) -> Task:
    task = find(database, task_id)
    # Only what the request has, and not the defaults.
    for field, value in changes.model_dump(exclude_unset=True).items():
        setattr(task, field, value)
    database.commit()
    return task


@router.delete("/{task_id}", status_code=204)
def delete_task(task_id: int, database: Database) -> None:
    database.delete(find(database, task_id))
    database.commit()


def find(database: Database, task_id: int) -> Task:
    task = database.get(Task, task_id)
    if task is None:
        raise HTTPException(404, f"There is no task {task_id}")
    return task
