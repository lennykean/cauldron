from fastapi.testclient import TestClient


def test_new_task_is_open_and_in_the_list(client: TestClient) -> None:
    created = client.post("/tasks", json={"title": " Buy milk "})
    assert created.status_code == 201
    task = created.json()
    assert task == {"id": task["id"], "title": "Buy milk", "done": False}
    assert client.get("/tasks").json() == [task]


def test_task_needs_a_title(client: TestClient) -> None:
    assert client.post("/tasks", json={"title": "  "}).status_code == 422
    assert client.get("/tasks").json() == []


def test_changes_one_thing_and_leaves_the_rest(client: TestClient) -> None:
    task = client.post("/tasks", json={"title": "Buy milk"}).json()
    changed = client.patch(f"/tasks/{task['id']}", json={"done": True})
    assert changed.json() == {**task, "done": True}


def test_deleted_task_is_gone(client: TestClient) -> None:
    task = client.post("/tasks", json={"title": "Buy milk"}).json()
    assert client.delete(f"/tasks/{task['id']}").status_code == 204
    assert client.delete(f"/tasks/{task['id']}").status_code == 404
