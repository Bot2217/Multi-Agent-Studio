from fastapi.testclient import TestClient

from api.app import create_app
from api.preferences import role_config
from core.orchestrator import load_config
from core.secrets import MemoryStore, use_secret_store


def test_preferences_merge_existing_data_and_apply_role_override(tmp_path, monkeypatch):
    import core.ui_helpers as helpers

    settings = tmp_path / "user_settings.json"
    monkeypatch.setattr(helpers, "SETTINGS_PATH", settings)
    helpers.save_user_settings({"theme": "ember", "workspace_path": "/example"})
    config = load_config()
    client = TestClient(
        create_app(config=config, token="test"),
        base_url="http://127.0.0.1",
        headers={"Authorization": "Bearer test"},
    )
    assert client.get("/api/v1/preferences").json()["palette"] == "warm"
    response = client.patch("/api/v1/preferences", json={"language": "en", "max_steps": 27})
    assert response.status_code == 200
    assert response.json()["max_steps"] == 27
    assert helpers.load_user_settings()["workspace_path"] == "/example"
    assert client.patch("/api/v1/preferences", json={"shell_timeout": 1}).status_code == 422

    assert client.patch("/api/v1/agents/developer", json={"enabled": False}).status_code == 200
    assert client.get("/api/v1/agents/developer").json()["enabled"] is False
    assert role_config(config)["agents"]["developer"]["enabled"] is False
    assert client.patch("/api/v1/agents/developer", json={"enabled": None}).status_code == 200
    assert client.get("/api/v1/agents/developer").json()["enabled"] is True


def test_key_updates_hide_values_and_require_token(tmp_path, monkeypatch):
    import core.ui_helpers as helpers

    monkeypatch.setattr(helpers, "ENV_PATH", tmp_path / ".env")
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    store = MemoryStore()
    use_secret_store(store)
    try:
        client = TestClient(create_app(token="test"), base_url="http://127.0.0.1")
        path = "/api/v1/preferences/keys/GOOGLE_API_KEY"
        assert client.put(path, json={"value": "sample-key"}).status_code == 401
        client.headers["Authorization"] = "Bearer test"
        result = client.put(path, json={"value": "sample-key"})
        assert result.json() == {"present": True}
        assert store.get("GOOGLE_API_KEY") == "sample-key"
        keys = client.get("/api/v1/preferences/keys").json()
        assert keys["GOOGLE_API_KEY"] is True and "sample-key" not in str(keys)
        invalid = client.put(path, json={"value": "malformed-secret\nvalue"})
        assert "malformed-secret" not in invalid.text
        assert client.put(path, json={"value": ""}).json() == {"present": False}
        assert not store.get("GOOGLE_API_KEY")
    finally:
        use_secret_store(None)


def test_desktop_run_requires_a_writable_absolute_folder(tmp_path, monkeypatch):
    client = TestClient(
        create_app(token="test"),
        base_url="http://127.0.0.1",
        headers={"Authorization": "Bearer test"},
    )
    task = {"text": "fixture", "pipeline": "single"}
    path = "/api/v1/tasks"
    assert (
        client.post(path, json={**task, "workspace": "."}).json()["detail"] == "invalid_workspace"
    )
    occupied = tmp_path / "regular.txt"
    occupied.write_text("fixture")
    assert client.post(path, json={**task, "workspace": str(occupied)}).status_code == 422
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    accepted = client.post(path, json={**task, "workspace": " ~/new "})
    assert accepted.status_code == 201
    assert accepted.json()["workspace"] == str(tmp_path / "new")
