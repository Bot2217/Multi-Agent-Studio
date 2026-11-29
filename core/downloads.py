"""Pause, resume and cancel one model download without talking to the network."""

from __future__ import annotations

import threading
from dataclasses import dataclass

from contracts.v1 import LocalModelStatus
from core.i18n import t
from core.local_runtime import LocalRuntimeError


@dataclass
class _Slot:
    pause: threading.Event
    cancel: threading.Event
    status: LocalModelStatus
    thread: threading.Thread | None = None


class DownloadManager:
    def __init__(self, pull) -> None:
        self._pull = pull
        self._slots: dict[str, _Slot] = {}
        self._lock = threading.Lock()

    def statuses(self) -> list[LocalModelStatus]:
        with self._lock:
            return [slot.status for slot in self._slots.values()]

    def status(self, name: str) -> LocalModelStatus | None:
        with self._lock:
            slot = self._slots.get(name)
            return None if slot is None else slot.status

    def start(self, name: str) -> LocalModelStatus:
        with self._lock:
            return self._start_locked(name)

    def _start_locked(self, name: str) -> LocalModelStatus:
        slot = self._slots.get(name)
        if slot and slot.thread is not None:
            return slot.status
        slot = _Slot(
            pause=threading.Event(),
            cancel=threading.Event(),
            status=LocalModelStatus(name=name, state="downloading", progress=0, message=""),
        )
        self._slots[name] = slot

        def worker() -> None:
            def cancel() -> bool:
                return slot.pause.is_set() or slot.cancel.is_set()

            def on_progress(text: str, done: int, total: int) -> None:
                progress = (done / total) if total else None
                self._write(
                    name,
                    state="downloading",
                    progress=progress,
                    completed=done,
                    total=total or None,
                    message=text,
                )

            try:
                self._pull(name, on_progress, cancel)
            except LocalRuntimeError as exc:
                self._finish(name, exc.message)
            except Exception:
                self._finish(name, t("ollama.download_failed"))
                raise
            else:
                self._finish(name)

        slot.thread = threading.Thread(target=worker, name=f"pull-{name}", daemon=True)
        slot.thread.start()
        return slot.status

    def pause(self, name: str) -> LocalModelStatus | None:
        with self._lock:
            slot = self._slots.get(name)
            if slot is None:
                return None
            if slot.thread is not None and not slot.cancel.is_set():
                slot.pause.set()
            return slot.status

    def resume(self, name: str) -> LocalModelStatus | None:
        with self._lock:
            slot = self._slots.get(name)
            if slot is None:
                return None
            if slot.status.state != "paused":
                return slot.status
            return self._start_locked(name)

    def cancel(self, name: str) -> LocalModelStatus | None:
        with self._lock:
            slot = self._slots.get(name)
            if slot is None:
                return None
            if slot.status.state == "paused":
                slot.status = self._cancelled(name)
            elif slot.thread is not None:
                slot.cancel.set()
                slot.pause.clear()
            return slot.status

    @staticmethod
    def _cancelled(name: str) -> LocalModelStatus:
        return LocalModelStatus(name=name, state="missing", message=t("ollama.model_cancelled"))

    def _finish(self, name: str, failure: str | None = None) -> None:
        with self._lock:
            slot = self._slots[name]
            if failure is None:
                slot.status = slot.status.model_copy(
                    update={"state": "installed", "progress": 1, "message": ""}
                )
            elif slot.cancel.is_set():
                slot.status = self._cancelled(name)
            elif slot.pause.is_set():
                slot.status = slot.status.model_copy(
                    update={"state": "paused", "message": t("api.paused")}
                )
            else:
                slot.status = slot.status.model_copy(update={"state": "error", "message": failure})
            slot.thread = None

    def forget(self, name: str) -> None:
        with self._lock:
            slot = self._slots.get(name)
            if slot is not None and slot.thread is None:
                del self._slots[name]

    def _write(self, name: str, **fields) -> None:
        with self._lock:
            slot = self._slots[name]
            data = slot.status.model_dump()
            data.update(fields)
            slot.status = LocalModelStatus.model_validate(data)
