"""Authenticated desktop controls for SSH and configured MCP servers."""

from __future__ import annotations

import re
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator

from core.mcp_client import McpServer, load_mcp_config, open_client
from core.paths import code_root, data_root
from core.ui_helpers import load_user_settings, update_user_settings
from tools.remote import RemoteDevice, RemoteManager


class SshRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    host: str = Field(pattern=r"^[A-Za-z0-9:.][A-Za-z0-9.:%_-]{0,252}$")
    username: str = Field(default="root", pattern=r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$")
    key_path: str = Field(default="", max_length=1500)
    port: int = Field(default=22, ge=1, le=65535)
    command: str = Field(min_length=1, max_length=4000)


class McpRegistration(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(pattern=r"^[A-Za-z0-9_][A-Za-z0-9_-]{0,79}$")
    url: str = Field(max_length=500)

    @field_validator("url")
    @classmethod
    def validate_url(cls, raw: str) -> str:
        url = urlsplit(raw)
        if url.scheme not in {"http", "https"} or not url.hostname:
            raise ValueError("invalid MCP URL")
        if url.username or url.password or url.query or url.fragment:
            raise ValueError("MCP URL must not include secrets")
        if url.port is not None and not 1 <= url.port <= 65535:
            raise ValueError("invalid MCP port")
        return urlunsplit(url)


def configured_servers(settings: dict | None = None) -> dict[str, McpServer]:
    settings = load_user_settings() if settings is None else settings
    defaults = data_root() / "mcp.yaml"
    config = load_mcp_config(defaults if defaults.is_file() else code_root() / "config/mcp.yaml")
    records = settings.get("mcp_endpoints")
    if isinstance(records, dict):
        for name, raw in records.items():
            if raw is None:
                config.pop(name, None)
                continue
            try:
                endpoint = McpRegistration(name=name, url=raw)
            except ValueError:
                continue
            config[name] = McpServer(name=name, transport="http", url=endpoint.url)
    return config


def public_address(server: McpServer) -> str:
    if server.transport != "http":
        return ""
    url = urlsplit(server.url)
    return urlunsplit((url.scheme, url.netloc.rsplit("@", 1)[-1], url.path, "", ""))


def connections_router() -> APIRouter:
    router = APIRouter()

    @router.post("/api/v1/ssh/check")
    def check_ssh(body: SshRequest):
        if not body.command.strip():
            raise HTTPException(422, "missing_command")
        manager = RemoteManager()
        manager.add_device(
            RemoteDevice(
                name="studio",
                host=body.host,
                user=body.username,
                port=body.port,
                key_path=str(Path(body.key_path).expanduser()) if body.key_path else None,
            )
        )
        return {"output": manager.run_ssh("studio", body.command, timeout=35)[-200_000:]}

    @router.get("/api/v1/mcp/servers")
    def list_servers():
        return [
            {"name": name, "transport": server.transport, "url": public_address(server)}
            for name, server in configured_servers().items()
        ]

    @router.post("/api/v1/mcp/servers")
    def save_server(body: McpRegistration):
        def update(raw):
            entries = raw.get("mcp_endpoints")
            entries = dict(entries) if isinstance(entries, dict) else {}
            entries[body.name] = body.url
            raw["mcp_endpoints"] = entries

        update_user_settings(update)
        return {"saved": True}

    @router.delete("/api/v1/mcp/servers/{name}")
    def delete_server(name: str):
        if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_-]{0,79}", name):
            raise HTTPException(422, "invalid_mcp_name")

        def update(raw):
            entries = raw.get("mcp_endpoints")
            entries = dict(entries) if isinstance(entries, dict) else {}
            entries[name] = None
            raw["mcp_endpoints"] = entries

        update_user_settings(update)
        return {"deleted": True}

    @router.post("/api/v1/mcp/servers/{name}/check")
    def check_server(name: str):
        server = configured_servers().get(name)
        if server is None:
            raise HTTPException(404, "mcp_not_found")
        # A stdio server may block on stdout. Keep endpoint checks to the
        # bounded HTTP transport while preserving existing stdio definitions.
        if server.transport != "http":
            raise HTTPException(409, "mcp_check_requires_http")
        try:
            with closing(open_client(server)) as client:
                return {"tools": [item.name for item in client.list_tools()]}
        except Exception:
            raise HTTPException(503, "mcp_unavailable") from None

    return router
