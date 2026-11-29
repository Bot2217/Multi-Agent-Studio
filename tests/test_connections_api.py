from types import SimpleNamespace

from fastapi.testclient import TestClient

from api.app import create_app
from core.mcp_client import _read_sse_response


def test_mcp_crud_checks_tools_and_redacts_userinfo(tmp_path, monkeypatch):
    import api.connections as connections
    import core.ui_helpers as helpers

    monkeypatch.setattr(helpers, "SETTINGS_PATH", tmp_path / "user_settings.json")
    monkeypatch.setattr(connections, "data_root", lambda: tmp_path)
    monkeypatch.setattr(
        connections,
        "open_client",
        lambda server: SimpleNamespace(list_tools=lambda: [SimpleNamespace(name="list_notes")]),
    )
    client = TestClient(
        create_app(token="test"),
        base_url="http://127.0.0.1",
        headers={"Authorization": "Bearer test"},
    )
    path = "/api/v1/mcp/servers"
    assert client.post(path, json={"name": "notes", "url": "http://localhost:7337/mcp"}).is_success
    assert client.post(f"{path}/notes/check").json() == {"tools": ["list_notes"]}
    assert client.get(path).json() == [
        {"name": "notes", "transport": "http", "url": "http://localhost:7337/mcp"}
    ]
    assert (
        client.post(path, json={"name": "bad", "url": "http://user:pass@localhost/mcp"}).status_code
        == 422
    )
    assert client.delete(f"{path}/notes").is_success
    assert client.get(path).json() == []


def test_mcp_stream_ignores_unrelated_messages():
    import io

    data = b'data: {"id":2,"result":{}}\n\ndata: {"id":3,"result":{"tools":[]}}\n\n'
    assert _read_sse_response(io.BytesIO(data), 3) == {"id": 3, "result": {"tools": []}}


def test_ssh_validates_destination_before_invocation(monkeypatch):
    from tools.remote import RemoteManager

    monkeypatch.setattr(RemoteManager, "run_ssh", lambda *_args, **_kwargs: "fixture")
    client = TestClient(
        create_app(token="test"),
        base_url="http://127.0.0.1",
        headers={"Authorization": "Bearer test"},
    )
    path = "/api/v1/ssh/check"
    assert client.post(path, json={"host": "-invalid", "command": "pwd"}).status_code == 422
    assert client.post(path, json={"host": "machine.local", "command": "pwd"}).json() == {
        "output": "fixture"
    }
