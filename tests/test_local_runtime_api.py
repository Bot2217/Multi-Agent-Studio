from fastapi.testclient import TestClient

from api.app import create_app
from api.local_models import RuntimeController
from core.local_runtime import InstalledModel, Probe


class Runtime:
    base_url = "http://127.0.0.1:11434"

    def __init__(self):
        self.deleted = []

    def probe(self):
        return Probe(running=True, external=True)

    def disk_free(self):
        return 100

    def ram_free(self):
        return None

    def log_tail(self):
        return ""

    def installed_models(self):
        return [] if self.deleted else [InstalledModel("team/test:1b", 50)]

    def ensure_running(self):
        return self.probe()

    def delete_model(self, name):
        self.deleted.append(name)


def test_ollama_status_and_delete_are_authenticated_and_use_the_shared_runtime():
    runtime = Runtime()
    client = TestClient(
        create_app(token="test", runtime=RuntimeController(runtime)),
        base_url="http://127.0.0.1",
    )
    path = "/api/v1/runtime/ollama"
    assert client.get(path).status_code == 401
    client.headers["Authorization"] = "Bearer test"
    assert client.get(path).json()["runtime"]["external"]
    assert client.get("/api/v1/models/local").json()[0]["name"] == "team/test:1b"
    assert client.post(f"{path}/delete", json={"name": "team/test:1b"}).json()["deleted"]
    assert runtime.deleted == ["team/test:1b"]
    assert client.get("/api/v1/models/local").json() == []
