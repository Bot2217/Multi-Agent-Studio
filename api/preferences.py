"""Desktop settings backed by the standard per-user settings file."""

from __future__ import annotations

import os
import re
from copy import deepcopy
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError, field_validator

from core.catalog import load_models_catalog, runnable_models
from core.paths import data_root
from core.themes import migrate_appearance
from core.ui_helpers import (
    KEY_NAMES,
    load_keys_from_env,
    load_user_settings,
    update_provider_key,
    update_user_settings,
)


class Preferences(BaseModel):
    model_config = ConfigDict(extra="forbid")

    theme: Literal["auto", "dark", "light"] = "auto"
    palette: Literal["graphite", "warm"] = "graphite"
    language: Literal["auto", "ru", "en"] = "auto"
    max_steps: int = Field(default=25, ge=5, le=80)
    shell_timeout: int = Field(default=120, ge=10, le=300)
    keep_awake: bool = True
    keep_display: bool = False
    onboarding_seen: bool = False
    workspace_path: str = Field(default="", max_length=4096)

    ollama_base: str = Field(default="http://127.0.0.1:11434", max_length=250)
    ollama_models_dir: str = Field(default="", max_length=1500)

    @field_validator("ollama_base")
    @classmethod
    def validate_ollama_url(cls, value: str) -> str:
        url = urlsplit(value)
        if (
            url.scheme not in {"http", "https"}
            or not url.hostname
            or url.username
            or url.password
            or url.query
            or url.fragment
            or url.path not in {"", "/"}
        ):
            raise ValueError("Ollama requires an HTTP origin")
        if url.port is not None and not 1 <= url.port <= 65535:
            raise ValueError("invalid port")
        return value.rstrip("/")


class RoleChanges(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool | None = None
    temperature: float | None = Field(default=None, ge=0, le=2)
    model: str | None = Field(default=None, max_length=350)


class KeyChange(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    value: SecretStr

    @field_validator("value")
    @classmethod
    def validate_value(cls, value: SecretStr) -> SecretStr:
        raw = value.get_secret_value().strip()
        if len(raw) > 4096 or not re.fullmatch(r"[A-Za-z0-9._~+:/\-=]*", raw):
            raise ValueError("invalid key format")
        return SecretStr(raw)


def read_preferences(raw: dict | None = None) -> Preferences:
    raw = load_user_settings() if raw is None else raw
    theme, palette = migrate_appearance(raw.get("theme"), raw.get("palette"))
    values = {
        "theme": theme,
        "palette": palette,
        "workspace_path": os.getenv("WORKSPACE_PATH") or str(data_root() / "workspace"),
    }
    for key in (
        "language",
        "max_steps",
        "shell_timeout",
        "keep_awake",
        "keep_display",
        "onboarding_seen",
        "workspace_path",
        "ollama_base",
        "ollama_models_dir",
    ):
        if key not in raw or (key == "workspace_path" and not raw[key]):
            continue
        try:
            values[key] = getattr(Preferences.model_validate({key: raw[key]}), key)
        except ValidationError:
            pass
    return Preferences.model_validate(values)


def role_config(base: dict, settings: dict | None = None) -> dict:
    config = deepcopy(base)
    raw = load_user_settings() if settings is None else settings
    overrides = raw.get("agent_overrides")
    if not isinstance(overrides, dict):
        return config
    for role, values in (config.get("agents") or {}).items():
        change = overrides.get(role)
        if not isinstance(values, dict) or not isinstance(change, dict):
            continue
        for field in RoleChanges.model_fields.keys() & change.keys():
            try:
                parsed = RoleChanges.model_validate({field: change[field]})
            except ValidationError:
                continue
            value = getattr(parsed, field)
            if value is not None:
                values[field] = value
    return config


def preferences_router(config: dict) -> APIRouter:
    router = APIRouter()

    @router.get("/api/v1/models/providers")
    def provider_catalogue():
        fields = (
            "litellm",
            "name",
            "provider",
            "billing",
            "price_status",
            "price_input_per_1m",
            "price_output_per_1m",
            "context",
            "best_for",
            "source",
            "last_verified",
        )
        return [{key: model.get(key) for key in fields} for model in load_models_catalog().values()]

    @router.get("/api/v1/preferences")
    def settings():
        return read_preferences()

    @router.patch("/api/v1/preferences")
    def save_settings(changes: dict):
        def update(raw):
            try:
                merged = Preferences.model_validate(
                    {**read_preferences(raw).model_dump(), **changes}
                )
            except ValidationError:
                raise HTTPException(422, "invalid_preferences") from None
            raw.update(merged.model_dump())
            return merged

        return update_user_settings(update)

    @router.patch("/api/v1/agents/{role_id}")
    def save_role(role_id: str, changes: RoleChanges):
        base = (config.get("agents") or {}).get(role_id)
        if not isinstance(base, dict):
            raise HTTPException(404, "agent_not_found")
        if changes.model is not None:
            models = runnable_models(load_models_catalog())
            allowed = set(models) | {item.get("litellm") for item in models.values()}
            allowed |= set((config.get("models") or {}).values())
            if changes.model not in allowed and not re.fullmatch(
                r"ollama_chat/[A-Za-z0-9][A-Za-z0-9._:/-]{0,250}", changes.model
            ):
                raise HTTPException(422, "invalid_model")

        def update(raw):
            overrides = raw.get("agent_overrides")
            if not isinstance(overrides, dict):
                overrides = {}
            values = overrides.get(role_id)
            if not isinstance(values, dict):
                values = {}
            for name, value in changes.model_dump(exclude_unset=True).items():
                if value is None:
                    values.pop(name, None)
                else:
                    values[name] = value
            if values:
                overrides[role_id] = values
            else:
                overrides.pop(role_id, None)
            raw["agent_overrides"] = overrides

        update_user_settings(update)
        return {"saved": True}

    @router.get("/api/v1/preferences/keys")
    def key_status():
        keys = load_keys_from_env()
        return {name: bool(keys.get(name)) for name in KEY_NAMES}

    @router.put("/api/v1/preferences/keys/{name}")
    async def save_key(name: str, request: Request):
        if name not in KEY_NAMES:
            raise HTTPException(404, "invalid_provider")
        try:
            change = KeyChange.model_validate_json(await request.body())
        except ValidationError:
            raise HTTPException(422, "invalid_key") from None
        from starlette.concurrency import run_in_threadpool

        try:
            await run_in_threadpool(update_provider_key, name, change.value.get_secret_value())
        except Exception:
            raise HTTPException(503, "key_store_unavailable") from None
        return {"present": bool(change.value.get_secret_value())}

    return router
