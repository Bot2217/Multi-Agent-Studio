"""Control the same Ollama runtime used by API runs and model downloads."""

from __future__ import annotations

import threading
from dataclasses import asdict
from pathlib import Path

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from contracts.v1 import LocalModelStatus
from core.i18n import t
from core.local_runtime import LocalRuntimeError
from core.ollama_runtime import OllamaRuntime
from core.ui_helpers import load_user_settings


class ModelSelection(BaseModel):
    name: str = Field(min_length=1, max_length=256)


class RuntimeController:
    def __init__(self, runtime=None) -> None:
        saved = load_user_settings()
        directory = saved.get("ollama_models_dir")
        self.runtime = runtime or OllamaRuntime(
            models_dir=Path(directory).expanduser()
            if isinstance(directory, str) and directory
            else None,
            base_url=str(saved.get("ollama_base") or "http://127.0.0.1:11434"),
        )
        self._lock = threading.Lock()
        self._start_lock = threading.Lock()
        self.model_mutation = threading.Lock()
        self._cancel = threading.Event()
        self._installation = {"state": "idle", "completed": 0, "total": 0, "message": ""}

    def status(self) -> dict:
        with self._lock:
            installation = dict(self._installation)
        return {
            "runtime": asdict(self.runtime.probe()),
            "installation": installation,
            "disk_bytes": self.runtime.disk_free(),
            "ram_bytes": self.runtime.ram_free(),
            "log": self.runtime.log_tail(),
        }

    def installed(self) -> list[LocalModelStatus]:
        try:
            return [
                LocalModelStatus(name=item.name, state="installed", size_bytes=item.size_bytes)
                for item in self.runtime.installed_models()
            ]
        except LocalRuntimeError:
            return []

    def ensure_running(self):
        with self._start_lock:
            with self._lock:
                if self._installation["state"] == "installing":
                    raise LocalRuntimeError("download_failed", t("ollama.unpacking"))
            return self.runtime.ensure_running()

    def pull(self, name, progress, cancelled):
        self.ensure_running()
        self.runtime.pull(name, progress, cancelled)

    def start_install(self) -> None:
        with self._start_lock, self._lock:
            if self._installation["state"] == "installing":
                return
            self._cancel.clear()
            self._installation = {"state": "installing", "completed": 0, "total": 0, "message": ""}
            threading.Thread(target=self._install, daemon=True, name="ulei-ollama-install").start()

    def _install(self) -> None:
        def progress(message, completed, total):
            with self._lock:
                self._installation.update(completed=completed, total=total, message=message)

        try:
            self.runtime.install(progress, self._cancel.is_set)
        except Exception as exc:
            with self._lock:
                self._installation.update(
                    state="idle" if self._cancel.is_set() else "error",
                    message=exc.message
                    if isinstance(exc, LocalRuntimeError)
                    else t("ollama.download_failed"),
                )
        else:
            with self._lock:
                self._installation.update(state="idle", message="")

    def cancel_install(self) -> None:
        with self._lock:
            if self._installation["state"] == "installing":
                self._cancel.set()


def local_runtime_router(controller: RuntimeController, downloads) -> APIRouter:
    router = APIRouter(prefix="/api/v1/runtime/ollama")

    @router.get("")
    def status():
        return controller.status()

    @router.post("/install", status_code=202)
    def install():
        controller.start_install()
        return {"accepted": True}

    @router.post("/cancel", status_code=202)
    def cancel():
        controller.cancel_install()
        return {"accepted": True}

    @router.post("/start")
    def start():
        try:
            return asdict(controller.ensure_running())
        except LocalRuntimeError as exc:
            raise HTTPException(409, exc.code) from None

    @router.post("/delete")
    def delete(body: ModelSelection):
        with controller.model_mutation:
            current = downloads.status(body.name)
            if current is not None and current.state in {"downloading", "paused"}:
                raise HTTPException(409, "download_in_progress")
            try:
                controller.runtime.delete_model(body.name)
            except LocalRuntimeError as exc:
                raise HTTPException(409, exc.code) from None
            downloads.forget(body.name)
        return {"deleted": True}

    return router
