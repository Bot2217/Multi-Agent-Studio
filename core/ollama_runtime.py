"""Ollama as a local runtime the hive can install, start and stop."""

from __future__ import annotations

import atexit
import hashlib
import hmac
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import time
import zipfile
from collections import deque
from pathlib import Path
from typing import Callable, Mapping
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener, urlopen

import psutil
import zstandard

from core.http_trust import https_context
from core.i18n import t
from core.local_runtime import (
    InstalledModel,
    LocalRuntimeError,
    Probe,
    default_models_dir,
    default_ollama_home,
)

DOWNLOAD_ROOT = "https://github.com/ollama/ollama/releases/latest/download/"
CHECKSUM_NAME = "sha256sum.txt"
_MAX_CHECKSUM_BYTES = 1024 * 1024
# Tag plus asset on github.com. The CDN redirect that follows is not a release URL.
_RELEASE_ASSET = re.compile(
    r"^https://github\.com/ollama/ollama/releases/download/"
    r"(?P<tag>[A-Za-z0-9][A-Za-z0-9._+-]{0,79})/(?P<name>[^/]+)$"
)
ASSETS = {
    ("win32", "amd64"): "ollama-windows-amd64.zip",
    ("win32", "arm64"): "ollama-windows-arm64.zip",
    ("linux", "x86_64"): "ollama-linux-amd64.tar.zst",
    ("linux", "aarch64"): "ollama-linux-arm64.tar.zst",
    ("darwin", "x86_64"): "ollama-darwin.tgz",
    ("darwin", "arm64"): "ollama-darwin.tgz",
}
_MANAGED: list[subprocess.Popen] = []
# PCI vendors Ollama can execute on: NVIDIA CUDA, AMD ROCm/Vulkan, Intel Vulkan.
_VENDOR_BY_ID = {"10de": "nvidia", "1002": "amd", "8086": "intel"}
_VEN_ID = re.compile(r"ven_([0-9a-f]{4})", re.IGNORECASE)
_INTEL_NAME = re.compile(
    r"\barc\b|iris|uhd graphics|hd graphics|intel(?:\(r\))? graphics",
    re.IGNORECASE,
)
_AMD_NAME = re.compile(r"radeon|\bamd\b", re.IGNORECASE)
_NVIDIA_NAME = re.compile(r"\b(?:nvidia|geforce|quadro|tesla|rtx|gtx)\b", re.IGNORECASE)
# Inbox, remote and virtual adapters report a "GPU" but cannot run a model.
_SOFTWARE_ADAPTERS = (
    "basic display",
    "basic render",
    "remote display",
    "remote desktop",
    "hyper-v",
    "indirect display",
    "virtual display",
    "vmware",
    "virtualbox",
    "parallels",
    "citrix",
    "qemu",
    "virtio",
    "standard vga",
)
_DISPLAY_CLASS = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}"


def _shutdown_managed() -> None:
    for proc in list(_MANAGED):
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


atexit.register(_shutdown_managed)


def asset_name(system: str | None = None, machine: str | None = None) -> str:
    system = system or sys.platform
    machine = (machine or platform.machine() or "").lower()
    if machine in {"amd64", "x86_64"}:
        machine = "amd64" if system == "win32" else "x86_64"
    elif machine in {"arm64", "aarch64"}:
        machine = "arm64" if system != "linux" else "aarch64"
    name = ASSETS.get((system, machine))
    if not name:
        raise LocalRuntimeError(
            "download_failed",
            t("ollama.no_build", system=system, machine=machine),
        )
    return name


def gpu_available(
    which: Callable[[str], str | None] | None = None,
    devices: list[Path] | None = None,
    *,
    system: str | None = None,
    adapters: list[tuple[str, str]] | None = None,
) -> bool:
    """True when Ollama has a GPU it can use on this machine.

    NVIDIA (`nvidia-smi`) and AMD ROCm (`rocminfo`) count on every OS.
    macOS uses Metal. Linux Intel, AMD and NVIDIA cards show up as
    `/dev/dri` or `/dev/kfd`. Windows has neither node: Intel Arc and other
    Vulkan GPUs are display adapters, so the adapter list is what finds them.
    An explicit `devices` list is only the Linux device-node check (tests
    pass `[]` to force "no GPU"). Software and remote adapters do not count.
    """
    finder = which or shutil.which
    if finder("nvidia-smi") or finder("rocminfo"):
        return True
    if devices is not None:
        return any(path.exists() for path in devices)
    platform_name = system or sys.platform
    if platform_name == "darwin":
        return True
    if platform_name == "win32":
        return any(
            _adapter_vendors(name, hardware_id) for name, hardware_id in _windows_adapters(adapters)
        )
    return any(path.exists() for path in (Path("/dev/kfd"), Path("/dev/dri")))


def windows_vulkan_overrides(
    env: Mapping[str, str],
    *,
    which: Callable[[str], str | None],
    system: str,
    adapters: list[tuple[str, str]] | None = None,
) -> dict[str, str]:
    """Env vars so a Windows Intel or AMD GPU is actually used.

    Ollama leaves integrated GPUs out unless `OLLAMA_IGPU_ENABLE=1`. Arc 140T
    on a Zenbook is one of those, and some builds also need `OLLAMA_VULKAN=1`
    before the Vulkan backend starts. Values already set by the user stay as
    they are. NVIDIA and ROCm are not touched, so CUDA and HIP stay in charge
    there. macOS and Linux are unchanged.
    """
    if system != "win32":
        return {}
    if which("nvidia-smi") or which("rocminfo"):
        return {}
    vendors: set[str] = set()
    for name, hardware_id in _windows_adapters(adapters):
        vendors.update(_adapter_vendors(name, hardware_id))
    if "nvidia" in vendors or not ({"intel", "amd"} & vendors):
        return {}
    extra: dict[str, str] = {}
    if not str(env.get("OLLAMA_VULKAN") or "").strip():
        extra["OLLAMA_VULKAN"] = "1"
    if not str(env.get("OLLAMA_IGPU_ENABLE") or "").strip():
        extra["OLLAMA_IGPU_ENABLE"] = "1"
    return extra


def _windows_adapters(adapters: list[tuple[str, str]] | None) -> list[tuple[str, str]]:
    if adapters is not None:
        return adapters
    try:
        return _windows_display_adapters()
    except OSError:
        return []


def _adapter_vendors(name: str, hardware_id: str) -> set[str]:
    if _software_adapter(name):
        return set()
    found = {
        vendor
        for vendor in (
            _VENDOR_BY_ID.get(match.group(1).lower()) for match in _VEN_ID.finditer(hardware_id)
        )
        if vendor
    }
    if found:
        return found
    folded = name or ""
    vendors: set[str] = set()
    if _INTEL_NAME.search(folded):
        vendors.add("intel")
    if _AMD_NAME.search(folded):
        vendors.add("amd")
    if _NVIDIA_NAME.search(folded):
        vendors.add("nvidia")
    return vendors


def _software_adapter(name: str) -> bool:
    folded = name.casefold()
    return any(marker in folded for marker in _SOFTWARE_ADAPTERS)


def _adapters_from_records(
    records: list[tuple[str, dict[str, list[str]]]],
) -> list[tuple[str, str]]:
    adapters: list[tuple[str, str]] = []
    for key_name, values in records:
        if not key_name.isdigit():
            continue
        description = [item for item in (values.get("DriverDesc") or []) if item]
        hardware_ids = [
            item
            for item in (values.get("MatchingDeviceId") or []) + (values.get("HardwareID") or [])
            if item
        ]
        label = description[0] if description else ""
        hardware_id = " ".join(hardware_ids)
        if not label and not hardware_id:
            continue
        adapters.append((label, hardware_id))
    return adapters


def _windows_display_adapters() -> list[tuple[str, str]]:
    try:
        import winreg
    except ImportError:
        return []
    access = winreg.KEY_READ | getattr(winreg, "KEY_WOW64_64KEY", 0)
    try:
        root = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, _DISPLAY_CLASS, 0, access)
    except OSError:
        return []
    records: list[tuple[str, dict[str, list[str]]]] = []
    try:
        index = 0
        while True:
            try:
                key_name = winreg.EnumKey(root, index)
            except OSError:
                break
            index += 1
            try:
                sub = winreg.OpenKey(root, key_name, 0, access)
            except OSError:
                continue
            try:
                records.append(
                    (
                        key_name,
                        {
                            "DriverDesc": _reg_strings(sub, "DriverDesc"),
                            "MatchingDeviceId": _reg_strings(sub, "MatchingDeviceId"),
                            "HardwareID": _reg_strings(sub, "HardwareID"),
                        },
                    )
                )
            finally:
                sub.Close()
    finally:
        root.Close()
    return _adapters_from_records(records)


def _reg_strings(key: object, name: str) -> list[str]:
    import winreg

    try:
        value, _kind = winreg.QueryValueEx(key, name)
    except OSError:
        return []
    if isinstance(value, str):
        text = value.strip()
        return [text] if text else []
    if isinstance(value, (list, tuple)):
        return [str(item).strip() for item in value if str(item).strip()]
    return []


class UrllibClient:
    def get(self, url: str, timeout: float = 5) -> tuple[int, bytes]:
        return self._read("GET", url, None, timeout)

    def post(self, url: str, body: dict, timeout: float = 30) -> tuple[int, bytes]:
        return self._read("POST", url, body, timeout)

    def delete(self, url: str, body: dict, timeout: float = 30) -> tuple[int, bytes]:
        return self._read("DELETE", url, body, timeout)

    def open_stream(self, url: str, body: dict, timeout: float = 30):
        return urlopen(self._request("POST", url, body), timeout=timeout)

    def download(
        self,
        url: str,
        dest: Path,
        on_progress: Callable[[str, int, int], None],
        cancel: Callable[[], bool],
    ) -> str:
        """Save ``url`` to ``dest``.

        Returns the GitHub release asset URL the bytes came from
        (``/releases/download/<tag>/<file>``) when the redirect chain shows it,
        otherwise ``url`` itself.
        """
        dest.parent.mkdir(parents=True, exist_ok=True)
        partial = dest.with_suffix(dest.suffix + ".part")
        try:
            request = Request(url, headers={"User-Agent": "ulei"})
            trail = _RedirectTrail()
            opener = build_opener(HTTPSHandler(context=https_context()), trail)
            with opener.open(request, timeout=60) as response:
                pinned = pinned_asset_url(trail.urls, url)
                total = int(response.headers.get("Content-Length") or 0)
                done = 0
                with partial.open("wb") as handle:
                    while True:
                        if cancel():
                            raise LocalRuntimeError(
                                "download_failed", t("ollama.download_cancelled")
                            )
                        chunk = response.read(1024 * 256)
                        if not chunk:
                            break
                        handle.write(chunk)
                        done += len(chunk)
                        on_progress(t("ollama.downloading_app"), done, total)
            partial.replace(dest)
            return pinned
        except LocalRuntimeError:
            partial.unlink(missing_ok=True)
            raise
        except (OSError, URLError, HTTPError) as exc:
            partial.unlink(missing_ok=True)
            raise LocalRuntimeError("download_failed") from exc

    def read_bytes(self, url: str, timeout: float = 60) -> bytes:
        request = Request(url, headers={"User-Agent": "ulei"})
        with urlopen(request, timeout=timeout, context=https_context()) as response:
            return response.read(_MAX_CHECKSUM_BYTES + 1)

    def _read(self, method: str, url: str, body: dict | None, timeout: float) -> tuple[int, bytes]:
        try:
            with urlopen(self._request(method, url, body), timeout=timeout) as response:
                return response.status, response.read()
        except HTTPError as exc:
            payload = exc.read() if exc.fp else b""
            return exc.code, payload

    def _request(self, method: str, url: str, body: dict | None) -> Request:
        data = None if body is None else json.dumps(body).encode("utf-8")
        headers = {"User-Agent": "ulei", "Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        return Request(url, data=data, headers=headers, method=method)


class OllamaRuntime:
    runtime_id = "ollama"

    @property
    def label(self) -> str:
        return t("ollama.provider")

    def __init__(
        self,
        home: Path | None = None,
        models_dir: Path | None = None,
        base_url: str = "http://127.0.0.1:11434",
        http: object | None = None,
        popen: Callable | None = None,
        which: Callable[[str], str | None] | None = None,
        gpu: Callable[[], bool] | None = None,
        *,
        system: str | None = None,
        adapters: list[tuple[str, str]] | None = None,
    ):
        self.home = Path(home) if home else default_ollama_home()
        self._models = Path(models_dir) if models_dir else default_models_dir()
        self.base_url = (base_url or "http://127.0.0.1:11434").rstrip("/")
        self.http = http or UrllibClient()
        self._popen = popen or subprocess.Popen
        self._which = which or shutil.which
        self._system = system or sys.platform
        self._adapters = adapters
        self._gpu = gpu or (
            lambda: gpu_available(self._which, system=self._system, adapters=self._adapters)
        )
        self._proc: subprocess.Popen | None = None
        self._log: deque[str] = deque(maxlen=400)

    def models_dir(self) -> Path:
        return self._models

    def set_models_dir(self, path: Path) -> None:
        self._models = Path(path)

    def disk_free(self) -> int:
        target = self._models if self._models.exists() else self._models.parent
        try:
            target.mkdir(parents=True, exist_ok=True)
            return shutil.disk_usage(target).free
        except OSError:
            return 0

    def ram_free(self) -> int | None:
        try:
            return psutil.virtual_memory().available
        except (OSError, NotImplementedError):
            return None

    def log_tail(self, limit: int = 200) -> str:
        lines = list(self._log)[-limit:]
        return "\n".join(lines)

    def probe(self) -> Probe:
        binary = self._binary_path()
        note = "" if self._gpu() else t("ollama.no_gpu")
        try:
            status, payload = self.http.get(f"{self.base_url}/api/tags", timeout=3)
        except URLError as exc:
            reason = getattr(exc, "reason", exc)
            if isinstance(reason, ConnectionRefusedError):
                return Probe(
                    binary=str(binary or ""), managed_binary=self._managed_binary(), gpu_note=note
                )
            return Probe(error="port_busy", binary=str(binary or ""), gpu_note=note)
        except OSError:
            return Probe(error="port_busy", binary=str(binary or ""), gpu_note=note)
        if status == 200 and _looks_like_tags(payload):
            return Probe(
                running=True,
                external=self._proc is None or (self._proc.poll() is not None),
                binary=str(binary or ""),
                managed_binary=self._managed_binary(),
                gpu_note=note,
            )
        return Probe(error="port_busy", binary=str(binary or ""), gpu_note=note)

    def install(
        self,
        on_progress: Callable[[str, int, int], None],
        cancel: Callable[[], bool],
    ) -> None:
        name = asset_name()
        archive = self.home / name
        url = DOWNLOAD_ROOT + name
        pinned = self.http.download(url, archive, on_progress, cancel) or url
        try:
            if cancel():
                raise LocalRuntimeError("download_failed", t("ollama.download_cancelled"))
            on_progress(t("ollama.checking_hash"), 0, 0)
            self._verify_download(archive, name, pinned)
            if cancel():
                raise LocalRuntimeError("download_failed", t("ollama.download_cancelled"))
            on_progress(t("ollama.unpacking"), 0, 0)
            _extract(archive, self.home)
        except LocalRuntimeError:
            raise
        except (OSError, tarfile.TarError, zipfile.BadZipFile, zstandard.ZstdError) as exc:
            raise LocalRuntimeError("download_failed", t("ollama.archive_bad")) from exc
        finally:
            archive.unlink(missing_ok=True)
        binary = self._find_unpacked()
        if binary is None:
            raise LocalRuntimeError("binary_missing")
        if os.name != "nt":
            binary.chmod(binary.stat().st_mode | 0o755)
        (self.home / ".ulei-managed").write_text(str(binary), encoding="utf-8")

    def ensure_running(self) -> Probe:
        state = self.probe()
        if state.running:
            return state
        if state.error == "port_busy":
            raise LocalRuntimeError("port_busy")
        binary = self._binary_path()
        if binary is None:
            raise LocalRuntimeError("binary_missing")
        self._models.mkdir(parents=True, exist_ok=True)
        env = os.environ.copy()
        env["OLLAMA_MODELS"] = str(self._models)
        env["OLLAMA_HOST"] = self.base_url.replace("http://", "").replace("https://", "")
        env.update(
            windows_vulkan_overrides(
                env,
                which=self._which,
                system=self._system,
                adapters=self._adapters,
            )
        )
        try:
            proc = self._popen(
                [str(binary), "serve"],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
            )
        except OSError as exc:
            raise LocalRuntimeError("binary_missing") from exc
        self._proc = proc
        _MANAGED.append(proc)
        if proc.stdout is not None:
            _spawn_reader(proc, self._log)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise LocalRuntimeError(
                    "binary_missing",
                    t("ollama.exited"),
                )
            try:
                status, payload = self.http.get(f"{self.base_url}/api/tags", timeout=2)
            except (URLError, OSError):
                time.sleep(0.4)
                continue
            if status == 200 and _looks_like_tags(payload):
                return self.probe()
            time.sleep(0.4)
        raise LocalRuntimeError("port_busy", t("ollama.no_answer"))

    def shutdown(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None or proc.poll() is not None:
            return
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()

    def installed_models(self) -> list[InstalledModel]:
        status, payload = self._api_get("/api/tags")
        if status != 200:
            raise LocalRuntimeError("port_busy")
        try:
            data = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise LocalRuntimeError("port_busy") from exc
        models = []
        for item in data.get("models") or []:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            models.append(InstalledModel(str(item["name"]), int(item.get("size") or 0)))
        return models

    def pull(
        self,
        name: str,
        on_progress: Callable[[str, int, int], None],
        cancel: Callable[[], bool],
    ) -> None:
        stream = self.http.open_stream(f"{self.base_url}/api/pull", {"name": name, "stream": True})
        try:
            for raw in stream:
                if cancel():
                    raise LocalRuntimeError("download_failed", t("ollama.model_cancelled"))
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                status, completed, total, error = parse_pull_line(line)
                if error:
                    if "not found" in error.lower():
                        raise LocalRuntimeError("model_not_found")
                    if "space" in error.lower() or "disk" in error.lower():
                        raise LocalRuntimeError("disk_full")
                    raise LocalRuntimeError("download_failed", error)
                on_progress(status or t("ollama.pulling"), completed, total)
        finally:
            close = getattr(stream, "close", None)
            if close:
                close()

    def delete_model(self, name: str) -> None:
        status, payload = self.http.delete(
            f"{self.base_url}/api/delete", {"name": name}, timeout=60
        )
        if status == 404:
            raise LocalRuntimeError("model_not_found")
        if status >= 400:
            text = payload.decode("utf-8", errors="replace")
            raise LocalRuntimeError("download_failed", text or t("ollama.download_failed"))

    def warmup(self, name: str) -> None:
        status, payload = self.http.post(
            f"{self.base_url}/api/generate",
            {
                "model": name,
                "prompt": "ok",
                "stream": False,
                "keep_alive": "10m",
                "options": {"num_predict": 1},
            },
            timeout=600,
        )
        text = payload.decode("utf-8", errors="replace").lower()
        if status == 404 or "not found" in text:
            raise LocalRuntimeError("model_not_found")
        if "out of memory" in text or "insufficient memory" in text:
            raise LocalRuntimeError("out_of_memory")
        if status >= 400:
            raise LocalRuntimeError("download_failed", t("ollama.warmup_failed"))

    def _verify_download(self, archive: Path, name: str, asset_url: str) -> None:
        try:
            url = checksum_url(asset_url)
            payload = self.http.read_bytes(url)
        except LocalRuntimeError:
            raise
        except (OSError, URLError) as exc:
            raise LocalRuntimeError("download_failed", t("ollama.hash_unavailable")) from exc
        if not isinstance(payload, (bytes, bytearray)) or len(payload) > _MAX_CHECKSUM_BYTES:
            raise LocalRuntimeError("download_failed", t("ollama.hash_unavailable"))
        try:
            text = bytes(payload).decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise LocalRuntimeError("download_failed", t("ollama.hash_unavailable")) from exc
        verify_sha256(archive, name, text)

    def _api_get(self, path: str) -> tuple[int, bytes]:
        try:
            return self.http.get(f"{self.base_url}{path}", timeout=5)
        except URLError as exc:
            reason = getattr(exc, "reason", exc)
            if isinstance(reason, ConnectionRefusedError):
                raise LocalRuntimeError("binary_missing", t("ollama.not_running")) from exc
            raise LocalRuntimeError("port_busy") from exc
        except OSError as exc:
            raise LocalRuntimeError("port_busy") from exc

    def _managed_binary(self) -> bool:
        return (self.home / ".ulei-managed").is_file()

    def _binary_path(self) -> Path | None:
        marker = self.home / ".ulei-managed"
        if marker.is_file():
            recorded = Path(marker.read_text(encoding="utf-8").strip())
            if recorded.is_file():
                return recorded
        found = self._find_unpacked()
        if found:
            return found
        system = self._which("ollama")
        return Path(system) if system else None

    def _find_unpacked(self) -> Path | None:
        names = {"ollama.exe", "ollama"}
        if not self.home.exists():
            return None
        for path in self.home.rglob("*"):
            if path.is_file() and path.name.lower() in names:
                return path
        return None


def parse_pull_line(line: str) -> tuple[str, int, int, str]:
    try:
        data = json.loads(line)
    except json.JSONDecodeError:
        return line[:120], 0, 0, ""
    if not isinstance(data, dict):
        return "", 0, 0, ""
    error = str(data.get("error") or "")
    status = str(data.get("status") or "")
    completed = int(data.get("completed") or 0)
    total = int(data.get("total") or 0)
    return status, completed, total, error


class _RedirectTrail(HTTPRedirectHandler):
    """Remember redirect targets so the checksum stays on the same release."""

    def __init__(self) -> None:
        super().__init__()
        self.urls: list[str] = []

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self.urls.append(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def pinned_asset_url(redirects: list[str], original: str) -> str:
    """GitHub ``/releases/download/<tag>/<file>`` from a redirect chain.

    ``/releases/latest/download/<file>`` first redirects to the tagged asset
    and then to the CDN. Only the tagged github.com URL pins the release.
    A CDN host or any other host is ignored, and ``original`` is kept.
    """
    asked = original.split("?", 1)[0].rsplit("/", 1)[-1]
    for candidate in redirects:
        clean = candidate.split("?", 1)[0]
        match = _RELEASE_ASSET.match(clean)
        if match and match.group("name") == asked:
            return clean
    return original


def checksum_url(asset_url: str) -> str:
    """``sha256sum.txt`` on the same Ollama release as ``asset_url``."""
    clean = asset_url.split("?", 1)[0]
    match = _RELEASE_ASSET.match(clean)
    if match:
        tag = match.group("tag")
        return f"https://github.com/ollama/ollama/releases/download/{tag}/{CHECKSUM_NAME}"
    if clean.startswith(DOWNLOAD_ROOT):
        return DOWNLOAD_ROOT + CHECKSUM_NAME
    raise LocalRuntimeError("download_failed", t("ollama.hash_unavailable"))


def parse_sha256sum(text: str, name: str) -> str | None:
    """Lower-case sha256 for ``name`` in a GNU ``sha256sum`` listing."""
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        digest, separator, rest = line.partition(" ")
        if not separator or not _is_sha256_hex(digest):
            continue
        filename = rest.strip()
        if filename.startswith("*"):
            filename = filename[1:]
        if filename.startswith("./") or filename.startswith(".\\"):
            filename = filename[2:]
        if filename == name:
            return digest.lower()
    return None


def verify_sha256(archive: Path, name: str, checksum_text: str) -> None:
    """Raise before unpacking when ``archive`` is not the published digest."""
    expected = parse_sha256sum(checksum_text, name)
    if expected is None:
        raise LocalRuntimeError("download_failed", t("ollama.hash_unavailable"))
    actual = _sha256_file(archive)
    if not hmac.compare_digest(actual, expected):
        raise LocalRuntimeError("download_failed", t("ollama.hash_mismatch"))


def _is_sha256_hex(value: str) -> bool:
    if len(value) != 64:
        return False
    return all(char in "0123456789abcdefABCDEF" for char in value)


def _sha256_file(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def _looks_like_tags(payload: bytes) -> bool:
    try:
        data = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return False
    return isinstance(data, dict) and "models" in data


def _extract(archive: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    if archive.suffix == ".zip":
        _extract_zip(archive, dest)
        return
    if archive.suffix == ".zst":
        with (
            archive.open("rb") as source,
            zstandard.ZstdDecompressor().stream_reader(source) as reader,
            tarfile.open(fileobj=reader, mode="r|") as handle,
        ):
            handle.extractall(dest, filter="data")
        return
    with tarfile.open(archive, "r:*") as handle:
        handle.extractall(dest, filter="data")


def _extract_zip(archive: Path, dest: Path) -> None:
    """Unpack a zip without writing outside ``dest``.

    ``ZipFile.extractall`` has no ``filter`` argument (unlike tar). Every
    member goes through ``tarfile.data_filter`` — the same ``filter="data"``
    tar extracts use — and is rejected when it is absolute, a link, or would
    leave ``dest``. Nothing is written until every member has passed.
    """
    with zipfile.ZipFile(archive) as handle:
        planned = [_plan_zip_member(info, dest) for info in handle.infolist()]
        for info, target, is_dir in planned:
            if is_dir:
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with handle.open(info, "r") as source, target.open("wb") as out:
                shutil.copyfileobj(source, out)


def _plan_zip_member(info: zipfile.ZipInfo, dest: Path) -> tuple[zipfile.ZipInfo, Path, bool]:
    kind = stat.S_IFMT(info.external_attr >> 16)
    if kind == stat.S_IFLNK:
        link = tarfile.TarInfo(_normalize_zip_name(info.filename or "link"))
        link.type = tarfile.SYMTYPE
        link.linkname = link.name
        raise tarfile.AbsoluteLinkError(link)
    if kind not in (0, stat.S_IFREG, stat.S_IFDIR):
        raise tarfile.FilterError(f"rejected zip member {info.filename!r}")
    if not info.filename:
        raise zipfile.BadZipFile("empty zip member name")
    names: list[str] = []
    for raw in (info.filename, info.orig_filename):
        if raw and raw not in names:
            names.append(raw)
    for raw in names:
        _zip_destination(raw, dest, directory=_zip_is_dir(info, raw))
    target, is_dir = _zip_destination(
        info.filename, dest, directory=_zip_is_dir(info, info.filename)
    )
    return info, target, is_dir


def _zip_is_dir(info: zipfile.ZipInfo, name: str) -> bool:
    return info.is_dir() or name.endswith("/") or name.endswith("\\")


def _normalize_zip_name(name: str) -> str:
    return name.replace("\\", "/")


def _zip_name_is_absolute(name: str) -> bool:
    if name.startswith("/"):
        return True
    head = name.split("/", 1)[0]
    return len(head) >= 2 and head[0].isalpha() and head[1] == ":"


def _zip_destination(name: str, dest: Path, *, directory: bool) -> tuple[Path, bool]:
    if "\x00" in name:
        raise tarfile.FilterError(f"rejected zip member {name!r}")
    normalized = _normalize_zip_name(name)
    member = tarfile.TarInfo(normalized)
    is_dir = directory or normalized.endswith("/")
    if is_dir:
        member.type = tarfile.DIRTYPE
    if _zip_name_is_absolute(normalized):
        raise tarfile.AbsolutePathError(member)
    filtered = tarfile.data_filter(member, os.fspath(dest))
    if filtered is None:
        raise tarfile.FilterError(f"rejected zip member {name!r}")
    parts: list[str] = []
    for part in _normalize_zip_name(filtered.name).split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            raise tarfile.OutsideDestinationError(member, os.fspath(dest))
        parts.append(part)
    root = dest.resolve()
    if not parts:
        if is_dir:
            return root, True
        raise zipfile.BadZipFile(f"empty zip member name: {name!r}")
    target = root.joinpath(*parts).resolve()
    if target == root or not target.is_relative_to(root):
        raise tarfile.OutsideDestinationError(member, os.fspath(target))
    return target, is_dir


def _spawn_reader(proc: subprocess.Popen, sink: deque[str]) -> None:
    import threading

    def read() -> None:
        stream = proc.stdout
        if stream is None:
            return
        for raw in stream:
            sink.append(raw.decode("utf-8", errors="replace").rstrip())

    threading.Thread(target=read, daemon=True).start()


def open_runtime(kind: str = "ollama", **kwargs) -> OllamaRuntime:
    if kind == "ollama":
        return OllamaRuntime(**kwargs)
    raise LocalRuntimeError("unsupported")
