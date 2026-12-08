"""Ollama manager logic with HTTP, downloads and processes mocked."""

import hashlib
import io
import json
import stat
import tarfile
import zipfile
from pathlib import Path
from urllib.error import URLError

import pytest
import zstandard

from core.local_runtime import (
    LibraryModel,
    LocalRuntimeError,
    ModelTag,
    assess_fit,
    catalog_entry,
    load_bundled_library,
    load_library,
    merge_library,
    message_for,
    parse_library_html,
)
from core.ollama_runtime import (
    CHECKSUM_NAME,
    DOWNLOAD_ROOT,
    OllamaRuntime,
    _adapters_from_records,
    _extract,
    asset_name,
    checksum_url,
    gpu_available,
    open_runtime,
    parse_pull_line,
    parse_sha256sum,
    pinned_asset_url,
    verify_sha256,
    windows_vulkan_overrides,
)


class FakeStream(io.BytesIO):
    def __iter__(self):
        yield from self.getvalue().splitlines(keepends=True)


class FakeHttp:
    def __init__(self):
        self.gets = {}
        self.posts = []
        self.deleted = []
        self.pull = []
        self.archive = b""
        self.downloads = []
        self.reads = []
        self.pinned_url = None
        self.checksum_body = b""

    def get(self, url, timeout=5):
        if url not in self.gets:
            raise URLError(ConnectionRefusedError())
        return self.gets[url]

    def post(self, url, body, timeout=30):
        self.posts.append((url, body))
        if body.get("model") == "missing":
            return 404, b'{"error":"model not found"}'
        if body.get("model") == "huge":
            return 500, b'{"error":"out of memory"}'
        return 200, b"{}"

    def delete(self, url, body, timeout=30):
        self.deleted.append(body["name"])
        return 200, b"{}"

    def open_stream(self, url, body, timeout=30):
        raw = "".join(self.pull).encode("utf-8")
        return FakeStream(raw)

    def download(self, url, dest, on_progress, cancel):
        self.downloads.append(url)
        if cancel():
            raise LocalRuntimeError("download_failed", "Загрузка отменена.")
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(self.archive)
        on_progress("Скачиваю Ollama", len(self.archive), len(self.archive))
        return self.pinned_url

    def read_bytes(self, url, timeout=60):
        self.reads.append(url)
        if isinstance(self.checksum_body, BaseException):
            raise self.checksum_body
        if isinstance(self.checksum_body, str):
            return self.checksum_body.encode("utf-8")
        return self.checksum_body


class FakeProc:
    def __init__(self):
        self.stdout = None
        self.returncode = None
        self.terminated = False

    def poll(self):
        return self.returncode

    def terminate(self):
        self.terminated = True
        self.returncode = 0

    def wait(self, timeout=None):
        return 0

    def kill(self):
        self.returncode = -9


def test_messages_are_russian():
    from core.i18n import set_language

    set_language("ru")
    assert "11434" in message_for("port_busy")
    assert "администратора" in message_for("binary_missing")
    assert "памяти" in message_for("out_of_memory")
    assert "процессор" in message_for("no_gpu")
    assert "диске" in message_for("disk_full")


def test_library_html_and_merge():
    page = '<a href="/library/llama3.2">Llama</a><a href="/library/new-model">'
    assert parse_library_html(page) == ["llama3.2", "new-model"]
    bundled = [
        LibraryModel("llama3.2", "Llama 3.2", "", [ModelTag("3b", 10, 20)]),
        LibraryModel("mistral", "Mistral", "", [ModelTag("7b", 5, 6)]),
    ]
    merged = merge_library(bundled, ["llama3.2", "new-model"])
    by_id = {item.model_id: item for item in merged}
    assert by_id["llama3.2"].tags[0].tag == "3b"
    assert by_id["new-model"].tags[0].tag == "latest"
    assert "mistral" in by_id
    assert merge_library(bundled, []) == bundled


def test_bundled_catalog_has_expected_families():
    models = {item.model_id: item for item in load_bundled_library()}
    for name in (
        "llama3.2",
        "qwen2.5",
        "qwen2.5-coder",
        "qwen3",
        "mistral",
        "gemma3",
        "phi4",
        "deepseek-r1",
        "codellama",
        "nomic-embed-text",
    ):
        assert name in models
        assert models[name].tags
        assert models[name].reference(models[name].tags[0].tag).startswith(name)


def test_fit_blocks_disk_and_warns_on_ram():
    tight = assess_fit(5_000, 1_000, 0, None)
    assert not tight.disk_ok
    assert "диске" in tight.message
    ram = assess_fit(100, 10**12, 8 * 1024**3, 2 * 1024**3)
    assert ram.disk_ok and not ram.ram_ok
    assert "памяти" in ram.message
    ok = assess_fit(100, 10**12, 1024, 10**12)
    assert ok.disk_ok and ok.ram_ok and ok.message == ""


def test_picker_entry_is_free_local():
    meta = catalog_entry("llama3.2:3b")
    assert meta["provider"] == "Ollama (локально)"
    assert meta["billing"] == "local"
    assert meta["price_input_per_1m"] == 0
    assert meta["litellm"] == "ollama_chat/llama3.2:3b"
    assert meta["free_tier"] is True


def test_library_fetch_falls_back_to_cache_and_bundle(tmp_path):
    bundled = [LibraryModel("llama3.2", "Llama", "", [ModelTag("3b", 1, 1)])]
    cache = tmp_path / "library.html"
    cache.write_text('<a href="/library/cached-model">', encoding="utf-8")
    used = {"fetch": 0}

    def fetch():
        used["fetch"] += 1
        raise OSError("offline")

    fresh = load_library(fetch=fetch, cache=cache, bundled=bundled, now=cache.stat().st_mtime + 10)
    assert used["fetch"] == 0
    assert any(item.model_id == "cached-model" for item in fresh)
    stale = load_library(
        fetch=fetch, cache=cache, bundled=bundled, now=cache.stat().st_mtime + 10**9
    )
    assert used["fetch"] == 1
    assert [item.model_id for item in stale] == ["llama3.2"]


def test_asset_names():
    assert asset_name("win32", "AMD64") == "ollama-windows-amd64.zip"
    assert asset_name("linux", "x86_64") == "ollama-linux-amd64.tar.zst"
    assert asset_name("linux", "arm64") == "ollama-linux-arm64.tar.zst"
    assert asset_name("darwin", "arm64") == "ollama-darwin.tgz"
    with pytest.raises(Exception):
        asset_name("haiku", "m68k")


def test_gpu_check_can_be_forced_off():
    assert gpu_available(which=lambda _name: None, devices=[]) is False
    assert (
        gpu_available(which=lambda name: "/usr/bin/nvidia-smi" if name == "nvidia-smi" else None)
        is True
    )
    assert (
        gpu_available(which=lambda name: "/usr/bin/rocminfo" if name == "rocminfo" else None)
        is True
    )


def _no_gpu_tool(_name: str) -> None:
    return None


def test_gpu_detection_keeps_metal_drm_and_cuda():
    assert gpu_available(which=_no_gpu_tool, system="darwin") is True
    assert gpu_available(which=_no_gpu_tool, system="linux", devices=[]) is False
    node = Path(__file__).parent
    assert gpu_available(which=_no_gpu_tool, system="linux", devices=[node]) is True
    assert gpu_available(which=_no_gpu_tool, system="win32", devices=[], adapters=[]) is False


def test_windows_intel_arc_and_other_vulkan_gpus_count():
    arc = ("Intel(R) Arc(TM) 140T GPU", r"PCI\VEN_8086&DEV_64A0")
    assert gpu_available(which=_no_gpu_tool, system="win32", adapters=[arc]) is True
    assert (
        gpu_available(
            which=_no_gpu_tool,
            system="win32",
            adapters=[("Intel(R) Arc(TM) 140T GPU", "")],
        )
        is True
    )
    assert (
        gpu_available(
            which=_no_gpu_tool,
            system="win32",
            adapters=[("Intel(R) Graphics", r"PCI\VEN_8086&DEV_64A0")],
        )
        is True
    )
    assert (
        gpu_available(
            which=_no_gpu_tool,
            system="win32",
            adapters=[("Intel(R) Iris(R) Xe Graphics", r"PCI\VEN_8086&DEV_9A49")],
        )
        is True
    )
    assert (
        gpu_available(
            which=_no_gpu_tool,
            system="win32",
            adapters=[("AMD Radeon RX 7800 XT", r"PCI\VEN_1002&DEV_747E")],
        )
        is True
    )
    assert (
        gpu_available(
            which=_no_gpu_tool,
            system="win32",
            adapters=[("NVIDIA GeForce RTX 4060 Laptop GPU", r"PCI\VEN_10DE&DEV_28E0")],
        )
        is True
    )
    mixed = [
        ("Microsoft Remote Display Adapter", ""),
        arc,
    ]
    assert gpu_available(which=_no_gpu_tool, system="win32", adapters=mixed) is True


def test_windows_without_a_real_gpu_stays_on_cpu():
    basic = [("Microsoft Basic Display Adapter", "")]
    assert gpu_available(which=_no_gpu_tool, system="win32", adapters=basic) is False
    assert (
        gpu_available(
            which=_no_gpu_tool,
            system="win32",
            adapters=[("Microsoft Basic Display Adapter", r"PCI\VEN_8086&DEV_64A0")],
        )
        is False
    )
    assert (
        gpu_available(
            which=_no_gpu_tool,
            system="win32",
            adapters=[("Microsoft Hyper-V Video", "")],
        )
        is False
    )
    assert (
        gpu_available(
            which=_no_gpu_tool,
            system="win32",
            adapters=[("VMware SVGA 3D", r"PCI\VEN_15AD&DEV_0405")],
        )
        is False
    )
    assert gpu_available(which=_no_gpu_tool, system="win32", adapters=[]) is False
    assert (
        gpu_available(
            which=_no_gpu_tool,
            system="win32",
            adapters=[("Qualcomm(R) Adreno(TM) GPU", r"PCI\VEN_5143&DEV_1234")],
        )
        is False
    )


def test_windows_adapter_reader_returns_a_list():
    from core.ollama_runtime import _windows_display_adapters

    found = _windows_display_adapters()
    assert isinstance(found, list)
    assert all(len(item) == 2 for item in found)


def test_display_class_records_skip_non_adapters():
    records = [
        ("Properties", {"DriverDesc": ["not an adapter"]}),
        (
            "0000",
            {
                "DriverDesc": ["Intel(R) Arc(TM) 140T GPU"],
                "MatchingDeviceId": [r"PCI\VEN_8086&DEV_64A0"],
                "HardwareID": [r"PCI\VEN_8086&DEV_64A0", ""],
            },
        ),
        ("0001", {}),
    ]
    assert _adapters_from_records(records) == [
        ("Intel(R) Arc(TM) 140T GPU", r"PCI\VEN_8086&DEV_64A0 PCI\VEN_8086&DEV_64A0")
    ]


def test_probe_hides_cpu_note_for_intel_arc_and_keeps_it_otherwise(tmp_path):
    arc = OllamaRuntime(
        home=tmp_path / "arc",
        http=FakeHttp(),
        which=_no_gpu_tool,
        system="win32",
        adapters=[("Intel(R) Arc(TM) 140T GPU", r"PCI\VEN_8086&DEV_64A0")],
    )
    assert arc.probe().gpu_note == ""
    missing = OllamaRuntime(
        home=tmp_path / "cpu",
        http=FakeHttp(),
        which=_no_gpu_tool,
        system="win32",
        adapters=[("Microsoft Basic Display Adapter", "")],
    )
    assert missing.probe().gpu_note == message_for("no_gpu")


def test_windows_vulkan_env_is_only_for_intel_and_amd():
    arc = [("Intel(R) Arc(TM) 140T GPU", r"PCI\VEN_8086&DEV_64A0")]
    enabled = windows_vulkan_overrides({}, which=_no_gpu_tool, system="win32", adapters=arc)
    assert enabled == {"OLLAMA_VULKAN": "1", "OLLAMA_IGPU_ENABLE": "1"}
    kept = windows_vulkan_overrides(
        {"OLLAMA_VULKAN": "0", "OLLAMA_IGPU_ENABLE": "0"},
        which=_no_gpu_tool,
        system="win32",
        adapters=arc,
    )
    assert kept == {}
    amd = [("AMD Radeon(TM) Graphics", r"PCI\VEN_1002&DEV_1900")]
    assert windows_vulkan_overrides({}, which=_no_gpu_tool, system="win32", adapters=amd) == {
        "OLLAMA_VULKAN": "1",
        "OLLAMA_IGPU_ENABLE": "1",
    }
    hybrid = [
        ("NVIDIA GeForce RTX 4060", r"PCI\VEN_10DE&DEV_2882"),
        ("Intel(R) Arc(TM) Graphics", r"PCI\VEN_8086&DEV_A780"),
    ]
    assert windows_vulkan_overrides({}, which=_no_gpu_tool, system="win32", adapters=hybrid) == {}
    assert (
        windows_vulkan_overrides(
            {},
            which=lambda name: "/usr/bin/nvidia-smi" if name == "nvidia-smi" else None,
            system="win32",
            adapters=arc,
        )
        == {}
    )
    assert windows_vulkan_overrides({}, which=_no_gpu_tool, system="linux", adapters=arc) == {}
    assert windows_vulkan_overrides({}, which=_no_gpu_tool, system="darwin", adapters=arc) == {}
    assert (
        windows_vulkan_overrides(
            {},
            which=_no_gpu_tool,
            system="win32",
            adapters=[("Microsoft Basic Display Adapter", "")],
        )
        == {}
    )


def test_managed_windows_server_receives_arc_vulkan_env(tmp_path, monkeypatch):
    monkeypatch.delenv("OLLAMA_VULKAN", raising=False)
    monkeypatch.delenv("OLLAMA_IGPU_ENABLE", raising=False)
    http = FakeHttp()
    binary = tmp_path / "ollama.exe"
    binary.write_text("", encoding="utf-8")
    (tmp_path / ".ulei-managed").write_text(str(binary), encoding="utf-8")
    seen = {}

    def popen(cmd, **kwargs):
        seen["cmd"] = cmd
        seen["env"] = kwargs["env"]
        http.gets["http://127.0.0.1:11434/api/tags"] = (200, b'{"models":[]}')
        return FakeProc()

    runtime = OllamaRuntime(
        home=tmp_path,
        models_dir=tmp_path / "models",
        http=http,
        popen=popen,
        which=_no_gpu_tool,
        system="win32",
        adapters=[("Intel(R) Arc(TM) 140T GPU", r"PCI\VEN_8086&DEV_64A0")],
    )
    state = runtime.ensure_running()
    assert state.running
    assert state.gpu_note == ""
    assert seen["cmd"][1] == "serve"
    assert seen["env"]["OLLAMA_VULKAN"] == "1"
    assert seen["env"]["OLLAMA_IGPU_ENABLE"] == "1"


def test_pull_line_and_cancel(tmp_path):
    assert parse_pull_line('{"status":"pulling","completed":5,"total":10}') == (
        "pulling",
        5,
        10,
        "",
    )
    assert parse_pull_line('{"error":"model not found"}')[3] == "model not found"
    http = FakeHttp()
    http.pull = [
        '{"status":"pulling","completed":1,"total":4}\n',
        '{"error":"model not found"}\n',
    ]
    runtime = OllamaRuntime(
        home=tmp_path, models_dir=tmp_path / "models", http=http, gpu=lambda: True
    )
    seen = []
    with pytest.raises(Exception) as caught:
        runtime.pull(
            "nope", lambda status, done, total: seen.append((status, done, total)), lambda: False
        )
    assert caught.value.code == "model_not_found"
    assert seen == [("pulling", 1, 4)]

    http.pull = ['{"status":"pulling","completed":1,"total":2}\n']
    with pytest.raises(Exception) as cancelled:
        runtime.pull("llama3.2:3b", lambda *_args: None, lambda: True)
    assert "отменена" in str(cancelled.value)


def test_reuses_running_server_and_does_not_spawn(tmp_path):
    http = FakeHttp()
    http.gets["http://127.0.0.1:11434/api/tags"] = (200, b'{"models":[]}')
    spawned = []
    runtime = OllamaRuntime(
        home=tmp_path,
        http=http,
        popen=lambda *args, **kwargs: spawned.append(args) or FakeProc(),
        which=lambda _name: None,
        gpu=lambda: True,
    )
    state = runtime.ensure_running()
    assert state.running and state.external
    assert spawned == []
    runtime.shutdown()
    assert spawned == []


def test_starts_managed_process_and_stops_only_that(tmp_path):
    http = FakeHttp()
    binary = tmp_path / "ollama"
    binary.write_text("#!/bin/sh\n", encoding="utf-8")
    binary.chmod(0o755)
    (tmp_path / ".ulei-managed").write_text(str(binary), encoding="utf-8")
    proc = FakeProc()
    calls = []

    def popen(cmd, **kwargs):
        calls.append((cmd, kwargs["env"]["OLLAMA_MODELS"]))
        http.gets["http://127.0.0.1:11434/api/tags"] = (200, b'{"models":[]}')
        return proc

    runtime = OllamaRuntime(
        home=tmp_path, models_dir=tmp_path / "models", http=http, popen=popen, gpu=lambda: False
    )
    state = runtime.ensure_running()
    assert calls and calls[0][0][1] == "serve"
    assert state.running
    assert state.gpu_note == message_for("no_gpu")
    runtime.shutdown()
    assert proc.terminated


def test_port_busy_and_missing_binary(tmp_path):
    http = FakeHttp()
    http.gets["http://127.0.0.1:11434/api/tags"] = (200, b"not json")
    runtime = OllamaRuntime(home=tmp_path, http=http, which=lambda _name: None, gpu=lambda: True)
    assert runtime.probe().error == "port_busy"
    with pytest.raises(Exception) as caught:
        runtime.ensure_running()
    assert caught.value.code == "port_busy"

    http.gets.clear()
    quiet = OllamaRuntime(home=tmp_path, http=http, which=lambda _name: None, gpu=lambda: True)
    with pytest.raises(Exception) as missing:
        quiet.ensure_running()
    assert missing.value.code == "binary_missing"


def _archive_bytes(name: str) -> bytes:
    buffer = io.BytesIO()
    if name.endswith(".zip"):
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("ollama.exe", b"binary")
            archive.writestr("lib/ollama/x.dll", b"dll")
    else:
        mode = "w" if name.endswith(".zst") else "w:gz"
        with tarfile.open(fileobj=buffer, mode=mode) as archive:
            payload = b"binary"
            info = tarfile.TarInfo("ollama")
            info.size = len(payload)
            info.mode = 0o755
            archive.addfile(info, io.BytesIO(payload))
    payload = buffer.getvalue()
    if name.endswith(".zst"):
        return zstandard.ZstdCompressor().compress(payload)
    return payload


def _matching_checksum(name: str, payload: bytes) -> str:
    digest = hashlib.sha256(payload).hexdigest()
    return f"{digest}  ./{name}\n"


def test_installs_archive_without_touching_a_system_binary(tmp_path):
    http = FakeHttp()
    name = asset_name()
    http.archive = _archive_bytes(name)
    http.checksum_body = _matching_checksum(name, http.archive)
    runtime = OllamaRuntime(home=tmp_path, http=http, gpu=lambda: True)
    runtime.install(lambda *_args: None, lambda: False)
    marker = (tmp_path / ".ulei-managed").read_text(encoding="utf-8")
    assert Path(marker).is_file()
    assert Path(marker).name.startswith("ollama")
    assert http.downloads[0].endswith(name)
    assert http.reads == [DOWNLOAD_ROOT + CHECKSUM_NAME]
    assert not (tmp_path / name).exists()


def test_list_delete_warmup(tmp_path):
    http = FakeHttp()
    http.gets["http://127.0.0.1:11434/api/tags"] = (
        200,
        json.dumps({"models": [{"name": "llama3.2:3b", "size": 20}]}).encode(),
    )
    runtime = OllamaRuntime(home=tmp_path, http=http, gpu=lambda: True)
    assert runtime.installed_models()[0].name == "llama3.2:3b"
    runtime.delete_model("llama3.2:3b")
    assert http.deleted == ["llama3.2:3b"]
    runtime.warmup("llama3.2:3b")
    with pytest.raises(Exception) as missing:
        runtime.warmup("missing")
    assert missing.value.code == "model_not_found"
    with pytest.raises(Exception) as memory:
        runtime.warmup("huge")
    assert memory.value.code == "out_of_memory"


def test_other_runtime_is_rejected():
    with pytest.raises(Exception) as caught:
        open_runtime("lmstudio")
    assert caught.value.code == "unsupported"


def test_zstandard_archive_keeps_extraction_inside_destination(tmp_path):
    archive = io.BytesIO()
    member = tarfile.TarInfo("../outside")
    with tarfile.open(fileobj=archive, mode="w") as tar:
        tar.addfile(member)
    compressed = tmp_path / "ollama-linux-arm64.tar.zst"
    compressed.write_bytes(zstandard.ZstdCompressor().compress(archive.getvalue()))
    with pytest.raises(tarfile.OutsideDestinationError):
        _extract(compressed, tmp_path / "runtime")
    assert not (tmp_path / "outside").exists()


def test_available_memory_reports_physical_memory():
    assert OllamaRuntime().ram_free() > 0


def test_parse_sha256sum_uses_the_official_listing_format():
    rocm = "ab" * 32
    windows = "cd" * 32
    linux = "ef" * 32
    listing = (
        f"{rocm}  ./ollama-windows-amd64-rocm.zip\n"
        f"{windows}  ./ollama-windows-amd64.zip\n"
        f"{linux} *ollama-linux-amd64.tar.zst\n"
        "# comment\n"
        "not-a-hash  ./ollama-darwin.tgz\n"
    )
    assert parse_sha256sum(listing, "ollama-windows-amd64.zip") == windows
    assert parse_sha256sum(listing, "ollama-linux-amd64.tar.zst") == linux
    assert parse_sha256sum(listing, "ollama-windows-amd64-rocm.zip") == rocm
    assert parse_sha256sum(listing, "ollama-darwin.tgz") is None
    assert parse_sha256sum(listing, "ollama-windows-amd64.zip.evil") is None


def test_verify_sha256_accepts_a_match_and_rejects_a_mismatch(tmp_path):
    archive = tmp_path / "ollama-linux-amd64.tar.zst"
    archive.write_bytes(b"ollama-bytes")
    digest = hashlib.sha256(b"ollama-bytes").hexdigest()
    verify_sha256(archive, archive.name, f"{digest}  ./{archive.name}\n")
    with pytest.raises(LocalRuntimeError) as mismatch:
        verify_sha256(archive, archive.name, f"{'ab' * 32}  ./{archive.name}\n")
    assert mismatch.value.code == "download_failed"
    assert "не совпала" in str(mismatch.value)
    with pytest.raises(LocalRuntimeError) as missing:
        verify_sha256(archive, archive.name, f"{digest}  ./other-file.tar.zst\n")
    assert "sha256sum.txt" in str(missing.value)
    assert "не совпала" not in str(missing.value)


def test_checksum_url_stays_on_the_release_that_was_downloaded():
    name = "ollama-linux-amd64.tar.zst"
    latest = DOWNLOAD_ROOT + name
    tagged = f"https://github.com/ollama/ollama/releases/download/v0.40.21/{name}"
    cdn = "https://release-assets.githubusercontent.com/github-production-release-asset/1"
    evil = f"https://evil.example/ollama/ollama/releases/download/v0.40.21/{name}"
    assert pinned_asset_url([tagged, cdn], latest) == tagged
    assert checksum_url(tagged) == (
        "https://github.com/ollama/ollama/releases/download/v0.40.21/" + CHECKSUM_NAME
    )
    assert pinned_asset_url([cdn, evil], latest) == latest
    assert checksum_url(latest) == DOWNLOAD_ROOT + CHECKSUM_NAME
    assert (
        pinned_asset_url(
            ["https://github.com/ollama/ollama/releases/download/v0.40.21/other.zip"],
            latest,
        )
        == latest
    )


def test_install_zip_accepts_matching_checksum(tmp_path, monkeypatch):
    name = "ollama-windows-amd64.zip"
    monkeypatch.setattr("core.ollama_runtime.asset_name", lambda system=None, machine=None: name)
    http = FakeHttp()
    http.archive = _archive_bytes(name)
    http.checksum_body = _matching_checksum(name, http.archive)
    http.pinned_url = f"https://github.com/ollama/ollama/releases/download/v0.40.21/{name}"
    runtime = OllamaRuntime(home=tmp_path, http=http, gpu=lambda: True)
    runtime.install(lambda *_args: None, lambda: False)
    assert (tmp_path / "ollama.exe").read_bytes() == b"binary"
    assert (tmp_path / "lib" / "ollama" / "x.dll").read_bytes() == b"dll"
    assert http.reads == [
        "https://github.com/ollama/ollama/releases/download/v0.40.21/" + CHECKSUM_NAME
    ]
    assert not (tmp_path / name).exists()


def test_install_does_not_unpack_when_checksum_mismatches(tmp_path, monkeypatch):
    name = "ollama-windows-amd64.zip"
    monkeypatch.setattr("core.ollama_runtime.asset_name", lambda system=None, machine=None: name)
    http = FakeHttp()
    http.archive = _archive_bytes(name)
    http.checksum_body = f"{'ab' * 32}  ./{name}\n"
    runtime = OllamaRuntime(home=tmp_path, http=http, gpu=lambda: True)
    with pytest.raises(LocalRuntimeError) as caught:
        runtime.install(lambda *_args: None, lambda: False)
    assert caught.value.code == "download_failed"
    assert "не совпала" in str(caught.value)
    assert "не распакован" in str(caught.value)
    assert not (tmp_path / "ollama.exe").exists()
    assert not (tmp_path / "lib").exists()
    assert not (tmp_path / name).exists()


def test_install_does_not_unpack_when_checksum_is_missing(tmp_path, monkeypatch):
    name = "ollama-darwin.tgz"
    monkeypatch.setattr("core.ollama_runtime.asset_name", lambda system=None, machine=None: name)
    http = FakeHttp()
    http.archive = _archive_bytes(name)
    http.checksum_body = URLError("offline")
    runtime = OllamaRuntime(home=tmp_path, http=http, gpu=lambda: True)
    with pytest.raises(LocalRuntimeError) as offline:
        runtime.install(lambda *_args: None, lambda: False)
    assert "sha256sum.txt" in str(offline.value)
    assert not (tmp_path / "ollama").exists()

    http.reads.clear()
    digest = hashlib.sha256(http.archive).hexdigest()
    http.checksum_body = f"{digest}  ./ollama-darwin.tgz.evil\n"
    with pytest.raises(LocalRuntimeError) as missing:
        runtime.install(lambda *_args: None, lambda: False)
    assert "sha256sum.txt" in str(missing.value)
    assert "не совпала" not in str(missing.value)
    assert not (tmp_path / "ollama").exists()
    assert not (tmp_path / name).exists()


def test_zip_extract_treats_windows_backslashes_as_separators(tmp_path):
    archive = tmp_path / "ollama-windows-amd64.zip"
    dest = tmp_path / "runtime"
    with zipfile.ZipFile(archive, "w") as handle:
        handle.writestr("ollama.exe", b"binary")
        handle.writestr("lib\\ollama\\x.dll", b"dll")
    _extract(archive, dest)
    assert (dest / "ollama.exe").read_bytes() == b"binary"
    assert (dest / "lib" / "ollama" / "x.dll").read_bytes() == b"dll"


def test_zip_extract_keeps_nested_files_inside_destination(tmp_path):
    archive = tmp_path / "ollama-windows-amd64.zip"
    dest = tmp_path / "runtime"
    with zipfile.ZipFile(archive, "w") as handle:
        handle.writestr("ollama.exe", b"binary")
        handle.writestr("lib/ollama/", b"")
        handle.writestr("lib/ollama/x.dll", b"dll")
    _extract(archive, dest)
    assert (dest / "ollama.exe").read_bytes() == b"binary"
    assert (dest / "lib" / "ollama" / "x.dll").read_bytes() == b"dll"


@pytest.mark.parametrize(
    "member",
    [
        "../outside",
        "foo/../../outside",
        "/tmp/outside",
        "..\\..\\outside",
        "C:/Windows/outside",
        "C:outside",
        "//server/share/outside",
    ],
)
def test_zip_extract_rejects_members_outside_destination(tmp_path, member):
    archive = tmp_path / "ollama-windows-amd64.zip"
    dest = tmp_path / "runtime"
    with zipfile.ZipFile(archive, "w") as handle:
        handle.writestr("ollama.exe", b"binary")
        handle.writestr(member, b"pwned")
    with pytest.raises(tarfile.FilterError):
        _extract(archive, dest)
    assert not (tmp_path / "outside").exists()
    assert list(dest.rglob("*")) == []


def test_zip_extract_rejects_symlink_member(tmp_path):
    archive = tmp_path / "ollama-windows-amd64.zip"
    dest = tmp_path / "runtime"
    info = zipfile.ZipInfo("escape")
    info.external_attr = (stat.S_IFLNK | 0o777) << 16
    with zipfile.ZipFile(archive, "w") as handle:
        handle.writestr(info, b"../outside")
    with pytest.raises(tarfile.FilterError):
        _extract(archive, dest)
    assert not (tmp_path / "outside").exists()
    assert not (dest / "escape").exists()
    assert list(dest.rglob("*")) == []


def test_zip_extract_rejects_member_through_symlinked_directory(tmp_path):
    dest = tmp_path / "runtime"
    outside = tmp_path / "outside"
    dest.mkdir()
    outside.mkdir()
    (dest / "lib").symlink_to(outside, target_is_directory=True)
    archive = tmp_path / "ollama-windows-amd64.zip"
    with zipfile.ZipFile(archive, "w") as handle:
        handle.writestr("lib/pwned.txt", b"pwned")
    with pytest.raises(tarfile.FilterError):
        _extract(archive, dest)
    assert not (outside / "pwned.txt").exists()
