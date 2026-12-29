"""faster-whisper provider with CUDA-first auto device and CPU fallback.

Ported from ``backend/stt_providers.py`` (Phase 3) and adapted for the standalone worker:
per-request model/device/compute overrides, local-only model loading by default, and
registry of pip-installed NVIDIA CUDA DLL directories before importing CTranslate2.
"""

from __future__ import annotations

import gc
import logging
import os
import sys
import sysconfig
import threading
from pathlib import Path
from typing import Any

import model_manager

from .base import ProviderError, ProviderUnavailable

logger = logging.getLogger(__name__)

_DLL_HANDLES: list[Any] = []
_DLL_LOCK = threading.Lock()
_CUDA_COUNT: int | None = None
_CUDA_LOCK = threading.Lock()


def _candidate_cuda_dirs() -> list[Path]:
    candidates: list[Path] = []
    env_dirs = os.getenv("NVIDIA_DLL_DIRS", "")
    if env_dirs:
        candidates.extend(Path(p) for p in env_dirs.split(os.pathsep) if p.strip())

    roots: list[Path] = []
    try:
        paths = sysconfig.get_paths()
        for key in ("purelib", "platlib"):
            raw = paths.get(key)
            if raw:
                roots.append(Path(raw))
    except Exception:
        logger.debug("sysconfig path lookup failed", exc_info=True)
    if getattr(sys, "frozen", False):
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            roots.append(Path(meipass))
        try:
            roots.append(Path(sys.executable).resolve().parent)
        except Exception:
            logger.debug("Could not resolve executable directory", exc_info=True)

    seen: set[str] = set()
    for root in roots:
        for sub in (
            root / "nvidia",
            root / "_internal" / "nvidia",
            root / "nvidia" / "cuda_runtime" / "bin",
        ):
            key = str(sub)
            if key in seen or not sub.is_dir():
                continue
            seen.add(key)
            for directory in sorted(sub.glob("*/bin")):
                if directory.is_dir():
                    candidates.append(directory)

    # De-duplicate while preserving order.
    unique: list[Path] = []
    seen_dirs: set[str] = set()
    for path in candidates:
        key = str(path).lower() if os.name == "nt" else str(path)
        if key not in seen_dirs:
            seen_dirs.add(key)
            unique.append(path)
    return unique


def register_cuda_dll_dirs() -> None:
    """Make pip-installed nvidia CUDA DLLs discoverable on Windows for CTranslate2."""
    if os.name != "nt":
        return
    with _DLL_LOCK:
        if _DLL_HANDLES:
            return
        try:
            current_path = os.environ.get("PATH", "")
            for directory in _candidate_cuda_dirs():
                try:
                    if hasattr(os, "add_dll_directory"):
                        _DLL_HANDLES.append(os.add_dll_directory(str(directory)))
                    if str(directory) not in current_path:
                        current_path = f"{directory}{os.pathsep}{current_path}"
                except Exception:  # noqa: BLE001 - one bad DLL dir must not abort registration
                    logger.debug("Could not register DLL directory %s", directory)
            os.environ["PATH"] = current_path
        except Exception:
            logger.debug("CUDA DLL directory registration skipped", exc_info=True)


def cuda_device_count() -> int:
    """Cached CTranslate2 CUDA device count (0 when CUDA is unavailable)."""
    global _CUDA_COUNT
    with _CUDA_LOCK:
        if _CUDA_COUNT is not None:
            return _CUDA_COUNT
        register_cuda_dll_dirs()
        try:
            import ctranslate2

            _CUDA_COUNT = int(ctranslate2.get_cuda_device_count())
        except Exception:  # noqa: BLE001 - ctranslate2 probe is best effort
            _CUDA_COUNT = 0
        return _CUDA_COUNT


def reset_cuda_probe_cache() -> None:
    """Testing helper: forget cached CUDA device count."""
    global _CUDA_COUNT
    with _CUDA_LOCK:
        _CUDA_COUNT = None


class FasterWhisperProvider:
    name = "local_whisper"

    def __init__(self, config: Any) -> None:
        self.config = config
        self._models: dict[tuple[str, str, str, str], Any] = {}
        self._lock = threading.Lock()
        self._import_lock = threading.Lock()
        self._available: bool | None = None
        self._cuda_disabled: bool = False

    def _import(self):
        register_cuda_dll_dirs()
        import ctranslate2
        import faster_whisper

        return faster_whisper, ctranslate2

    def is_available(self) -> bool:
        if self._available is None:
            with self._import_lock:
                if self._available is None:
                    try:
                        self._import()
                        self._available = True
                    except Exception:  # noqa: BLE001 - import failure means unavailable
                        self._available = False
        return self._available

    def _cuda_count(self) -> int:
        return cuda_device_count()

    def _resolve_device(
        self,
        device_override: str | None = None,
        compute_override: str | None = None,
    ) -> tuple[str, str]:
        setting = (device_override or self.config.whisper_device or "auto").lower()
        if self._cuda_disabled:
            device = "cpu"
        elif setting in {"cpu", "cuda"}:
            device = setting
        else:
            device = "cuda" if self._cuda_count() > 0 else "cpu"
        compute_setting = (
            compute_override or self.config.whisper_compute_type or "auto"
        ).lower()
        if compute_setting != "auto" and not (
            self._cuda_disabled and "float16" in compute_setting
        ):
            compute = compute_setting
        else:
            compute = "int8_float16" if device == "cuda" else "int8"
        return device, compute

    def _select_model(self, requested: str | None) -> str:
        """Pick the requested model, or the configured default with base fallback."""
        if requested:
            return requested
        configured = self.config.whisper_model or "small"
        if model_manager.whisper_model_cached(
            configured, self.config.whisper_model_dir
        ):
            return configured
        if model_manager.whisper_model_cached("base", self.config.whisper_model_dir):
            return "base"
        return configured

    def _load_model(self, model_name: str, device: str, compute: str) -> Any:
        faster_whisper, _ = self._import()
        source = model_manager.resolve_whisper_load(
            model_name,
            self.config.whisper_model_dir,
            self.config.allow_download,
        )
        kwargs: dict[str, Any] = {
            "device": device,
            "compute_type": compute,
            "cpu_threads": self.config.whisper_cpu_threads,
            "num_workers": self.config.whisper_num_workers,
            "local_files_only": bool(source["local_files_only"]),
        }
        if source["download_root"]:
            kwargs["download_root"] = str(source["download_root"])
        return faster_whisper.WhisperModel(str(source["model"]), **kwargs)

    def _get_model(self, model_name: str, device: str, compute: str) -> Any:
        if not self.is_available():
            raise ProviderUnavailable(self.name, "faster-whisper is not installed")
        source_key = str(self.config.whisper_model_dir or "")
        key = (model_name, device, compute, source_key)
        with self._lock:
            cached = self._models.get(key)
            if cached is not None:
                return cached
            model = self._load_model(model_name, device, compute)
            self._models[key] = model
            return model

    def _clear_models(self) -> None:
        with self._lock:
            self._models.clear()
        gc.collect()
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001 - torch is optional
            logger.debug("torch not available for CUDA cache cleanup")

    def _transcribe_sync(
        self,
        path: str,
        *,
        language: str = "auto",
        prompt: str = "",
        model: str | None = None,
        device: str | None = None,
        compute_type: str | None = None,
    ) -> dict[str, Any]:
        if not self.is_available():
            raise ProviderUnavailable(
                self.name,
                "faster-whisper is not installed (pip install -r stt-worker/requirements.txt)",
            )
        model_name = self._select_model(model)
        resolved_device, resolved_compute = self._resolve_device(device, compute_type)
        attempts: list[tuple[str, str]] = [(resolved_device, resolved_compute)]
        if resolved_device == "cuda":
            attempts.append(("cpu", "int8"))

        last_error: Exception | None = None
        for attempt_device, attempt_compute in attempts:
            try:
                whisper = self._get_model(model_name, attempt_device, attempt_compute)
                lang = language if language in {"vi", "en"} else None
                segments_iter, info = whisper.transcribe(
                    path,
                    language=lang,
                    beam_size=self.config.whisper_beam_size,
                    vad_filter=self.config.whisper_vad_filter,
                    initial_prompt=prompt or None,
                    condition_on_previous_text=False,
                )
                segments: list[dict[str, Any]] = []
                texts: list[str] = []
                for seg in segments_iter:
                    text = (getattr(seg, "text", "") or "").strip()
                    if text:
                        texts.append(text)
                        segments.append(
                            {
                                "start": float(getattr(seg, "start", 0.0) or 0.0),
                                "end": float(getattr(seg, "end", 0.0) or 0.0),
                                "text": text,
                                "speaker": "Speaker 1",
                            }
                        )
                return {
                    "text": " ".join(texts).strip(),
                    "segments": segments,
                    "language": getattr(info, "language", None) or lang,
                    "provider": self.name,
                    "model": model_name,
                    "device": attempt_device,
                    "compute_type": attempt_compute,
                }
            except Exception as exc:  # noqa: BLE001 - CUDA/OOM failures must fall back to CPU
                last_error = exc
                logger.warning(
                    "faster-whisper attempt failed (model=%s device=%s compute=%s): %s",
                    model_name,
                    attempt_device,
                    attempt_compute,
                    exc,
                )
                if attempt_device == "cuda":
                    if not self._cuda_disabled:
                        logger.warning(
                            "Disabling CUDA for subsequent faster-whisper requests after CUDA failure"
                        )
                    self._cuda_disabled = True
                    self._clear_models()
                    continue
        raise ProviderError(self.name, str(last_error) or "faster-whisper failed")

    def transcribe(
        self,
        path: str,
        *,
        language: str = "auto",
        prompt: str = "",
        model: str | None = None,
        device: str | None = None,
        compute_type: str | None = None,
    ) -> dict[str, Any]:
        return self._transcribe_sync(
            path,
            language=language,
            prompt=prompt,
            model=model,
            device=device,
            compute_type=compute_type,
        )

    def warmup(
        self,
        *,
        model: str | None = None,
        device: str | None = None,
        compute_type: str | None = None,
    ) -> dict[str, Any]:
        if not self.is_available():
            raise ProviderUnavailable(
                self.name,
                "faster-whisper is not installed (pip install -r stt-worker/requirements.txt)",
            )
        model_name = self._select_model(model)
        resolved_device, resolved_compute = self._resolve_device(device, compute_type)
        attempts: list[tuple[str, str]] = [(resolved_device, resolved_compute)]
        if resolved_device == "cuda":
            attempts.append(("cpu", "int8"))
        last_error: Exception | None = None
        for attempt_device, attempt_compute in attempts:
            try:
                self._get_model(model_name, attempt_device, attempt_compute)
                return {
                    "provider": self.name,
                    "model": model_name,
                    "device": attempt_device,
                    "compute_type": attempt_compute,
                }
            except Exception as exc:  # noqa: BLE001 - fall back to CPU if CUDA load fails
                last_error = exc
                if attempt_device == "cuda":
                    if not self._cuda_disabled:
                        logger.warning(
                            "Disabling CUDA for subsequent faster-whisper requests after CUDA failure"
                        )
                    self._cuda_disabled = True
                    self._clear_models()
                    continue
        raise ProviderError(
            self.name, str(last_error) or "faster-whisper warmup failed"
        )

    def unload(self) -> None:
        self._clear_models()

    def loaded_models(self) -> list[dict[str, str]]:
        with self._lock:
            return [
                {"model": key[0], "device": key[1], "compute_type": key[2]}
                for key in self._models
            ]

    def health(self) -> dict[str, Any]:
        installed = self.is_available()
        cuda_count = self._cuda_count()
        device, compute = self._resolve_device() if installed else (None, None)
        configured = self.config.whisper_model
        configured_cached = model_manager.whisper_model_cached(
            configured, self.config.whisper_model_dir
        )
        effective = self._select_model(None)
        effective_cached = model_manager.whisper_model_cached(
            effective, self.config.whisper_model_dir
        )
        loaded = self.loaded_models()
        return {
            "installed": installed,
            "model": configured,
            "model_cached": configured_cached,
            "effective_model": effective,
            "effective_model_cached": effective_cached,
            "device": device,
            "compute_type": compute,
            "cuda_device_count": cuda_count,
            "loaded": bool(loaded),
            "loaded_models": loaded,
        }
