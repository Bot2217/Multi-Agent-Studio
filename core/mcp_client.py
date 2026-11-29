"""MCP client for stdio and HTTP servers.

The framing follows the Model Context Protocol: JSON-RPC 2.0, and for stdio
a Content-Length header like the language server protocol.
"""

from __future__ import annotations

import json
import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Callable
from urllib.request import Request, urlopen

import yaml

from core.http_trust import https_context


@dataclass
class McpServer:
    name: str
    transport: str
    command: str = ""
    args: tuple[str, ...] = ()
    url: str = ""
    framing: str = "content_length"


@dataclass
class McpTool:
    name: str
    description: str = ""


class McpError(RuntimeError):
    pass


def load_mcp_config(path: Path | None) -> dict[str, McpServer]:
    if path is None or not path.is_file():
        return {}
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    servers: dict[str, McpServer] = {}
    raw = data.get("servers") or {}
    if not isinstance(raw, dict):
        return {}
    for name, item in raw.items():
        if not isinstance(item, dict):
            continue
        transport = str(item.get("transport") or "stdio")
        servers[str(name)] = McpServer(
            name=str(name),
            transport=transport,
            command=str(item.get("command") or ""),
            args=tuple(str(part) for part in (item.get("args") or [])),
            url=str(item.get("url") or ""),
            framing=str(item.get("framing") or "content_length"),
        )
    return servers


class McpClient:
    def __init__(
        self,
        request: Callable[[dict], dict],
        *,
        close_session: Callable[[], None] | None = None,
        protocol_version: str = "2024-11-05",
    ):
        self._request = request
        self._close_session = close_session
        self._protocol_version = protocol_version
        self._next = 1
        self._open = False
        self._lock = threading.RLock()
        self.process: subprocess.Popen | None = None

    def _rpc(self, method: str, params: dict | None = None, *, notify: bool = False) -> dict:
        with self._lock:
            return self._request_locked(method, params, notify=notify)

    def _request_locked(self, method, params, *, notify) -> dict:
        message: dict = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        if not notify:
            message["id"] = self._next
            self._next += 1
        response = self._request(message)
        if notify:
            return {}
        if not isinstance(response, dict):
            raise McpError("mcp response is not an object")
        if response.get("error"):
            raise McpError(str(response["error"]))
        result = response.get("result")
        return result if isinstance(result, dict) else {}

    def start(self) -> None:
        with self._lock:
            if self._open:
                return
            self._rpc(
                "initialize",
                {
                    "protocolVersion": self._protocol_version,
                    "capabilities": {},
                    "clientInfo": {"name": "ulei", "version": "0.2.0"},
                },
            )
            self._rpc("notifications/initialized", notify=True)
            self._open = True

    def close(self) -> None:
        if self._close_session is not None:
            with self._lock:
                self._close_session()
                self._open = False
        process = self.process
        if process is None:
            return
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        if process.stdin is not None:
            process.stdin.close()
        if process.stdout is not None:
            process.stdout.close()
        self.process = None

    def list_tools(self) -> list[McpTool]:
        self.start()
        result = self._rpc("tools/list", {})
        tools = []
        for item in result.get("tools") or []:
            if isinstance(item, dict) and item.get("name"):
                tools.append(McpTool(str(item["name"]), str(item.get("description") or "")))
        return tools

    def call(self, name: str, arguments: dict) -> str:
        self.start()
        result = self._rpc("tools/call", {"name": name, "arguments": arguments or {}})
        parts = []
        for block in result.get("content") or []:
            if isinstance(block, dict) and block.get("type") == "text":
                parts.append(str(block.get("text") or ""))
        if parts:
            return "\n".join(parts)
        return json.dumps(result, ensure_ascii=False)


def stdio_request(process: subprocess.Popen, framing: str = "content_length"):
    def request(message: dict) -> dict:
        if process.stdin is None or process.stdout is None:
            raise McpError("stdio pipes are closed")
        body = json.dumps(message).encode("utf-8")
        if framing == "newline":
            process.stdin.write(body + b"\n")
        else:
            process.stdin.write(f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body)
        process.stdin.flush()
        if message.get("id") is None:
            return {}
        if framing == "newline":
            return json.loads(process.stdout.readline(2_000_001).decode("utf-8"))
        return _read_frame(process.stdout)

    return request


def _read_frame(stream) -> dict:
    headers = {}
    while True:
        line = stream.readline()
        if not line:
            raise McpError("stdio closed")
        if line in {b"\r\n", b"\n"}:
            break
        key, _, value = line.decode("ascii", errors="replace").partition(":")
        headers[key.strip().lower()] = value.strip()
    length = int(headers.get("content-length") or 0)
    payload = stream.read(length) if length else b""
    data = json.loads(payload.decode("utf-8"))
    if not isinstance(data, dict):
        raise McpError("stdio frame is not an object")
    return data


def http_request(url: str, post: Callable[[str, dict], tuple[int, bytes]]):
    def request(message: dict) -> dict:
        if message.get("id") is None:
            post(url, message)
            return {}
        status, payload = post(url, message)
        if status >= 400:
            raise McpError(f"mcp http {status}")
        data = json.loads(payload.decode("utf-8"))
        if not isinstance(data, dict):
            raise McpError("mcp http body is not an object")
        return data

    return request


def open_client(server: McpServer, *, popen=None, post=None) -> McpClient:
    if server.transport == "stdio":
        if not server.command:
            raise McpError(f"{server.name}: stdio server has no command")
        spawn = popen or subprocess.Popen
        process = spawn(
            [server.command, *server.args],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        )
        client = McpClient(stdio_request(process, server.framing))
        client.process = process
        return client
    if server.transport == "http":
        if not server.url:
            raise McpError(f"{server.name}: http server has no url")
        if post:
            return McpClient(http_request(server.url, post))
        request, close_session = streamable_http_transport(server.url)
        return McpClient(request, close_session=close_session, protocol_version="2025-06-18")
    raise McpError(f"{server.name}: unknown transport {server.transport}")


def streamable_http_transport(url: str):
    session_id = None
    protocol = None
    trust = https_context() if url.lower().startswith("https:") else None

    def session_headers() -> dict[str, str]:
        headers = {}
        if session_id:
            headers["Mcp-Session-Id"] = session_id
        if protocol:
            headers["MCP-Protocol-Version"] = protocol
        return headers

    def request(message: dict) -> dict:
        nonlocal session_id, protocol
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            **session_headers(),
        }
        raw = Request(url, data=json.dumps(message).encode(), headers=headers, method="POST")
        with urlopen(raw, timeout=10, context=trust) as response:
            session_id = response.headers.get("Mcp-Session-Id") or session_id
            if message.get("id") is None:
                return {}
            if response.headers.get_content_type() == "text/event-stream":
                data = _read_sse_response(response, message["id"])
            else:
                data = json.loads(response.read(2_000_001))
        if not isinstance(data, dict):
            raise McpError("mcp http body is not an object")
        if message["method"] == "initialize":
            result = data.get("result") or {}
            protocol = result.get("protocolVersion") if isinstance(result, dict) else None
        return data

    def close() -> None:
        nonlocal session_id, protocol
        if session_id:
            raw = Request(url, headers=session_headers(), method="DELETE")
            try:
                with urlopen(raw, timeout=2, context=trust):
                    pass
            except OSError:
                pass
        session_id = protocol = None

    return request, close


def _read_sse_response(stream, request_id: int) -> dict:
    pieces = []
    total = 0
    for _ in range(512):
        line = stream.readline(2_000_001)
        total += len(line)
        if not line or total > 2_000_000:
            break
        line = line.rstrip(b"\r\n")
        if line.startswith(b"data:"):
            pieces.append(line[5:].lstrip(b" "))
        elif not line and pieces:
            data = json.loads(b"\n".join(pieces))
            pieces.clear()
            if isinstance(data, dict) and data.get("id") == request_id:
                return data
    raise McpError("missing MCP response")


def tool_callables(server_name: str, client: McpClient) -> dict[str, Callable[[dict], str]]:
    tools = {}
    for tool in client.list_tools():
        tool_name = tool.name

        def call(args: dict, _name=tool_name, _client=client) -> str:
            return _client.call(_name, args if isinstance(args, dict) else {})

        tools[f"mcp_{server_name}_{tool.name}"] = call
    return tools
