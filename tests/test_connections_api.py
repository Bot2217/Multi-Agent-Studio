import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

from api.app import create_app
from core.mcp_client import _read_sse_response


@pytest.fixture
def mcp_endpoint():
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def reply(self, status, body=b"", content_type="application/json", **headers):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            for key, value in headers.items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            message = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            method = message["method"]
            session = self.headers.get("Mcp-Session-Id")
            version = self.headers.get("Mcp-Protocol-Version")
            calls.append((method, session, version))
            if method == "initialize":
                assert message["params"]["protocolVersion"] == "2025-06-18"
                result = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": message["id"],
                        "result": {"protocolVersion": "2025-06-18"},
                    }
                ).encode()
                self.reply(200, result, **{"Mcp-Session-Id": "test-session"})
            elif method == "notifications/initialized":
                self.reply(202)
            else:
                frame = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": message["id"],
                        "result": {"tools": [{"name": "list_notes"}]},
                    }
                ).encode()
                self.reply(200, b"data: " + frame + b"\n\n", "text/event-stream")

        def do_DELETE(self):
            calls.append(
                (
                    "DELETE",
                    self.headers.get("Mcp-Session-Id"),
                    self.headers.get("Mcp-Protocol-Version"),
                )
            )
            self.reply(204)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/mcp", calls
        finally:
            server.shutdown()
            thread.join()


def test_mcp_crud_checks_tools_and_redacts_userinfo(tmp_path, monkeypatch, mcp_endpoint):
    import api.connections as connections
    import core.ui_helpers as helpers

    monkeypatch.setattr(helpers, "SETTINGS_PATH", tmp_path / "user_settings.json")
    monkeypatch.setattr(connections, "data_root", lambda: tmp_path)
    url, calls = mcp_endpoint
    client = TestClient(
        create_app(token="test"),
        base_url="http://127.0.0.1",
        headers={"Authorization": "Bearer test"},
    )
    path = "/api/v1/mcp/servers"
    assert client.post(path, json={"name": "notes", "url": url}).is_success
    assert client.post(f"{path}/notes/check").json() == {"tools": ["list_notes"]}
    assert client.get(path).json() == [{"name": "notes", "transport": "http", "url": url}]
    assert calls == [
        ("initialize", None, None),
        ("notifications/initialized", "test-session", "2025-06-18"),
        ("tools/list", "test-session", "2025-06-18"),
        ("DELETE", "test-session", "2025-06-18"),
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
