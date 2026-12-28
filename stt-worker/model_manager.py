"""Model discovery, cache checks and checksum helpers for the local STT worker.

Model locations:
  1. Explicit env overrides: ``LOCAL_WHISPER_MODEL_DIR`` / ``LOCAL_ZIPFORMER_MODEL_DIR``.
  2. ``STT_WORKER_MODELS_DIR`` (worker-specific root).
  3. ``LAXIS_DATA_DIR/models`` (runtime data directory used by the Node backend).
  4. Dev fallback: ``<project>/backend/data/models`` when it exists.
  5. Otherwise ``<exe-or-project-dir>/models``.

No model weights are downloaded by this module.
"""

from __future__ import annotations

import hashlib
import os
import sys
from pathlib import Path

DEFAULT_ZIPFORMER_MODEL = "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09"
ZIPFORMER_FILES = (
    "encoder.int8.onnx",
    "decoder.onnx",
    "joiner.int8.onnx",
    "tokens.txt",
)
ZIPFORMER_DOWNLOAD_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
    f"{DEFAULT_ZIPFORMER_MODEL}.tar.bz2"
)
# SHA-256 of the official zipformer-vi-30M-int8-2026-02-09 files (verified on the dev machine).
ZIPFORMER_FILE_SHA256 = {
    "encoder.int8.onnx": "8ef5286dd427eb108055c2ddc1982aa31e544706072d5ea228729292dacade68",
    "decoder.onnx": "cf2aa385b82c9d5d40cd29c3188af52d0249b3b78f0d4b7eb84ad502d50c7e7f",
    "joiner.int8.onnx": "7311d2e17b810ecea515d79c71cc4668af8759256a06fa01d27047772320c821",
    "tokens.txt": "ca8171f8bbd516c050b627582f2125c8f5f1f6ed967ab41b0fa9aae2cf61b492",
}
WHISPER_REQUIRED_FILES = ("model.bin", "config.json", "tokenizer.json")


def _env(env: dict[str, str] | None) -> dict[str, str]:
    return os.environ if env is None else env


def is_frozen() -> bool:
    return bool(getattr(sys, "frozen", False))


def project_root() -> Path:
    """Project root in dev mode; directory containing the exe when frozen."""
    if is_frozen():
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent.parent


def default_models_dir(env: dict[str, str] | None = None) -> Path:
    values = _env(env)
    override = (values.get("STT_WORKER_MODELS_DIR") or "").strip()
    if override:
        return Path(override).expanduser().resolve()
    data_dir = (values.get("LAXIS_DATA_DIR") or "").strip()
    if data_dir:
        return (Path(data_dir).expanduser() / "models").resolve()
    dev_fallback = project_root() / "backend" / "data" / "models"
    if dev_fallback.is_dir():
        return dev_fallback.resolve()
    return (project_root() / "models").resolve()


def hf_cache_dir(env: dict[str, str] | None = None) -> Path:
    values = _env(env)
    hf_home = values.get("HF_HOME") or values.get("HUGGINGFACE_HUB_CACHE")
    if hf_home:
        path = Path(hf_home).expanduser()
        return path if path.name == "hub" else path / "hub"
    return Path.home() / ".cache" / "huggingface" / "hub"


def whisper_repo_id(model: str) -> str:
    return model if "/" in model else f"Systran/faster-whisper-{model}"


def has_whisper_files(directory: Path) -> bool:
    """True when the directory looks like a faster-whisper CTranslate2 model."""
    if not directory.is_dir():
        return False
    if all((directory / name).is_file() for name in WHISPER_REQUIRED_FILES):
        return True
    snapshots = directory / "snapshots"
    if snapshots.is_dir():
        for snapshot in snapshots.iterdir():
            if snapshot.is_dir() and all(
                (snapshot / name).is_file() for name in WHISPER_REQUIRED_FILES
            ):
                return True
    return False


def find_local_whisper_dir(root: Path, model: str) -> Path | None:
    """Find a local faster-whisper model dir under ``root`` for ``model``."""
    if not root or not root.is_dir():
        return None
    repo = whisper_repo_id(model)
    cache_folder = "models--" + repo.replace("/", "--")
    candidates = [
        root,
        root / model,
        root / f"faster-whisper-{model}",
        root / cache_folder,
    ]
    for candidate in candidates:
        if has_whisper_files(candidate):
            return candidate
    return None


def whisper_model_cached(
    model: str,
    local_models_dir: Path | None = None,
    env: dict[str, str] | None = None,
) -> bool:
    values = _env(env)
    roots: list[Path] = []
    if local_models_dir:
        roots.append(Path(local_models_dir).expanduser())
    raw_env_dir = (values.get("LOCAL_WHISPER_MODEL_DIR") or "").strip()
    if raw_env_dir:
        roots.append(Path(raw_env_dir).expanduser())
    roots.append(default_models_dir(values))
    for root in roots:
        if find_local_whisper_dir(root, model):
            return True
    folder = "models--" + whisper_repo_id(model).replace("/", "--")
    return has_whisper_files(hf_cache_dir(values) / folder)


def resolve_whisper_load(
    model: str,
    local_models_dir: Path | None,
    allow_download: bool,
    env: dict[str, str] | None = None,
) -> dict[str, object]:
    """Return how to load a faster-whisper model.

    Keys: ``model`` (name or local path), ``download_root`` (or None),
    ``local_files_only``, ``cached``.
    """
    values = _env(env)
    roots: list[Path] = []
    if local_models_dir:
        roots.append(Path(local_models_dir).expanduser())
    raw_env_dir = (values.get("LOCAL_WHISPER_MODEL_DIR") or "").strip()
    if raw_env_dir:
        roots.append(Path(raw_env_dir).expanduser())
    roots.append(default_models_dir(values))
    for root in roots:
        local = find_local_whisper_dir(root, model)
        if local is not None:
            return {
                "model": str(local),
                "download_root": None,
                "local_files_only": True,
                "cached": True,
            }
    folder = "models--" + whisper_repo_id(model).replace("/", "--")
    if has_whisper_files(hf_cache_dir(values) / folder):
        return {
            "model": model,
            "download_root": None,
            "local_files_only": True,
            "cached": True,
        }
    download_root = (
        str(Path(local_models_dir).expanduser()) if local_models_dir else None
    )
    return {
        "model": model,
        "download_root": download_root,
        "local_files_only": not allow_download,
        "cached": False,
    }


def zipformer_model_dir(
    model_name: str,
    model_dir_override: Path | str | None,
    env: dict[str, str] | None = None,
) -> Path:
    if model_dir_override:
        return Path(model_dir_override).expanduser().resolve()
    raw_env_dir = (_env(env).get("LOCAL_ZIPFORMER_MODEL_DIR") or "").strip()
    if raw_env_dir:
        return Path(raw_env_dir).expanduser().resolve()
    return default_models_dir(env) / model_name


def zipformer_missing_files(model_dir: Path) -> list[str]:
    return [name for name in ZIPFORMER_FILES if not (model_dir / name).is_file()]


def zipformer_cached(model_dir: Path) -> bool:
    return not zipformer_missing_files(model_dir)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def zipformer_checksum_report(model_dir: Path) -> dict[str, dict[str, object]]:
    """Return per-file size and SHA-256 status against the pinned hashes."""
    report: dict[str, dict[str, object]] = {}
    for name in ZIPFORMER_FILES:
        file_path = model_dir / name
        expected = ZIPFORMER_FILE_SHA256.get(name)
        if not file_path.is_file():
            report[name] = {"exists": False, "ok": False, "expected": expected}
            continue
        actual = sha256_file(file_path)
        report[name] = {
            "exists": True,
            "size": file_path.stat().st_size,
            "sha256": actual,
            "expected": expected,
            "ok": expected is None or actual == expected,
        }
    return report
