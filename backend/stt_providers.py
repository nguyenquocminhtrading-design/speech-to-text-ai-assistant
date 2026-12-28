"""STT provider chain: Groq cloud -> local faster-whisper (GPU-first) -> Zipformer CPU."""

from __future__ import annotations

import asyncio
import gc
import inspect
import logging
import os
import random
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_DLL_HANDLES: list[Any] = []


def _register_cuda_dll_dirs() -> None:
    """Make pip-installed nvidia CUDA DLLs discoverable on Windows for CTranslate2."""
    if os.name != "nt" or _DLL_HANDLES:
        return
    try:
        import sysconfig

        site_root = Path(
            sysconfig.get_paths().get("purelib")
            or sysconfig.get_paths().get("platlib")
            or ""
        )
        candidates = []
        env_dirs = os.getenv("NVIDIA_DLL_DIRS", "")
        if env_dirs:
            candidates.extend(Path(p) for p in env_dirs.split(os.pathsep) if p.strip())
        nvidia_root = site_root / "nvidia"
        if nvidia_root.is_dir():
            candidates.extend(p for p in nvidia_root.glob("*/bin") if p.is_dir())
        current_path = os.environ.get("PATH", "")
        for directory in candidates:
            try:
                if hasattr(os, "add_dll_directory"):
                    _DLL_HANDLES.append(os.add_dll_directory(str(directory)))
                if str(directory) not in current_path:
                    current_path = f"{directory}{os.pathsep}{current_path}"
            except Exception:
                logger.debug("Could not register DLL directory %s", directory)
        os.environ["PATH"] = current_path
    except Exception:
        logger.debug("CUDA DLL directory registration skipped", exc_info=True)


_register_cuda_dll_dirs()

DEFAULT_GROQ_MODELS = ["whisper-large-v3-turbo", "whisper-large-v3"]
DEFAULT_PROVIDER_ORDER = ["groq", "local_whisper", "local_zipformer"]
DEFAULT_ZIPFORMER_MODEL = "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09"
ZIPFORMER_FILES = (
    "encoder.int8.onnx",
    "decoder.onnx",
    "joiner.int8.onnx",
    "tokens.txt",
)
ZIPFORMER_DOWNLOAD_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
    "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09.tar.bz2"
)
GROQ_WHISPER_VI_PROMPT = (
    "Đây là transcript cuộc họp doanh nghiệp tiếng Việt. "
    "Giữ nguyên tên người, tên công ty, số liệu, thuật ngữ kỹ thuật (API, frontend, backend, sprint, bug, deploy...). "
    "Phân đoạn đúng theo câu. Giữ đúng dấu câu và chính tả."
)
GROQ_WHISPER_EN_PROMPT = (
    "This is a business meeting recording. "
    "Preserve proper nouns, company names, numbers, technical terms (API, frontend, backend, sprint, bug, deploy...). "
    "Segment by sentence. Maintain punctuation and speaker changes."
)
GROQ_WHISPER_AUTO_PROMPT = (
    "Đây là transcript cuộc họp doanh nghiệp (Corporate meeting recording). "
    "Preserve proper nouns, company names, numbers, technical terms (API, sprint, deploy). "
    "Giữ nguyên tên riêng, số liệu, thuật ngữ kỹ thuật."
)


class STTProviderError(RuntimeError):
    def __init__(self, provider: str, message: str):
        super().__init__(message)
        self.provider = provider


class TranscriptionUnavailable(RuntimeError):
    """Raised when every configured provider failed or is unavailable."""


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except (TypeError, ValueError):
        return default


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, str(default)))
    except (TypeError, ValueError):
        return default


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() not in {"0", "false", "no", "off"}


def _project_data_dir() -> Path:
    return Path(__file__).resolve().parent / "data"


def _default_models_dir() -> Path:
    root = os.getenv("LAXIS_DATA_DIR")
    if root:
        return Path(root) / "models"
    return _project_data_dir() / "models"


def _hf_cache_dir() -> Path:
    hf_home = os.getenv("HF_HOME") or os.getenv("HUGGINGFACE_HUB_CACHE")
    if hf_home:
        p = Path(hf_home)
        return p if p.name == "hub" else p / "hub"
    return Path.home() / ".cache" / "huggingface" / "hub"


def _model_cached_locally(model: str, model_dir: Path | None) -> bool:
    candidates = []
    if model_dir:
        candidates.extend(
            [
                model_dir / model,
                model_dir / f"models--Systran--faster-whisper-{model}",
                model_dir / f"models--{model.replace('/', '--')}",
            ]
        )
    cache_name = model if "/" in model else f"Systran/faster-whisper-{model}"
    folder = "models--" + cache_name.replace("/", "--")
    candidates.append(_hf_cache_dir() / folder)
    for c in candidates:
        if c.is_dir() and any(c.iterdir()):
            return True
    return False


def _header_value(exc: Exception, name: str) -> str | None:
    response = getattr(exc, "response", None)
    headers = getattr(response, "headers", None)
    if headers is None:
        return None
    try:
        value = headers.get(name) or headers.get(name.lower())
        return str(value) if value is not None else None
    except Exception:
        return None


def _status_code(exc: Exception) -> int | None:
    status = getattr(exc, "status_code", None)
    if status is None:
        status = getattr(getattr(exc, "response", None), "status_code", None)
    try:
        return int(status) if status is not None else None
    except (TypeError, ValueError):
        return None


def _is_retryable(exc: Exception) -> bool:
    status = _status_code(exc)
    message = str(exc).lower()
    return status in {429, 503, 502, 504} or any(
        term in message
        for term in ("429", "503", "overload", "rate limit", "timeout", "timed out")
    )


def _is_model_missing(exc: Exception) -> bool:
    status = _status_code(exc)
    message = str(exc).lower()
    return status == 404 or any(
        term in message
        for term in (
            "model_not_found",
            "model not found",
            "does not exist",
            "decommissioned",
            "deprecated",
            "not found",
        )
    )


def _is_auth_error(exc: Exception) -> bool:
    return _status_code(exc) in {401, 403}


class GroqWhisperProvider:
    name = "groq"

    def __init__(self) -> None:
        self.api_key = os.getenv("GROQ_API_KEY") or os.getenv("OPENAI_API_KEY")
        self.base_url = os.getenv("GROQ_BASE_URL")
        self.timeout = _env_float("OPENAI_TIMEOUT_SECONDS", 120.0)
        raw_models = os.getenv("STT_GROQ_MODELS", "")
        self.models = [m.strip() for m in raw_models.split(",") if m.strip()] or list(
            DEFAULT_GROQ_MODELS
        )
        self.max_retries = max(1, _env_int("STT_MAX_RETRIES", 3))

    def is_available(self) -> bool:
        return bool(self.api_key)

    def _client(self):
        from openai import AsyncOpenAI

        kwargs: dict[str, Any] = {"api_key": self.api_key, "timeout": self.timeout}
        if self.base_url:
            kwargs["base_url"] = self.base_url
        return AsyncOpenAI(**kwargs)

    async def transcribe_chunk(
        self,
        path: str,
        *,
        language: str = "auto",
        prompt: str = "",
        vocabulary_hint: str = "",
    ) -> dict[str, Any]:
        if not self.api_key:
            raise STTProviderError(self.name, "Groq API key is not configured")
        client = self._client()
        errors: list[str] = []
        try:
            for model in self.models:
                kwargs: dict[str, Any] = {
                    "model": model,
                    "response_format": "verbose_json",
                    "timestamp_granularities": ["segment"],
                    "prompt": prompt,
                    "temperature": 0.0,
                }
                if language in {"vi", "en"}:
                    kwargs["language"] = language
                for attempt in range(self.max_retries):
                    try:
                        with open(path, "rb") as audio_file:
                            transcript = await client.audio.transcriptions.create(
                                file=audio_file, **kwargs
                            )
                        segments = []
                        for seg in getattr(transcript, "segments", None) or []:
                            text = (getattr(seg, "text", "") or "").strip()
                            if text:
                                segments.append(
                                    {
                                        "start": float(getattr(seg, "start", 0.0)),
                                        "end": float(getattr(seg, "end", 0.0)),
                                        "text": text,
                                        "speaker": "Speaker 1",
                                    }
                                )
                        return {
                            "text": (getattr(transcript, "text", "") or "").strip(),
                            "segments": segments,
                            "language": getattr(transcript, "language", None),
                            "provider": self.name,
                            "model": model,
                            "device": "cloud",
                        }
                    except Exception as exc:  # noqa: BLE001 - provider must classify external errors
                        logger.warning(
                            "Groq STT model %s attempt %d failed: %s",
                            model,
                            attempt + 1,
                            exc,
                        )
                        errors.append(f"{model}: {exc}")
                        if _is_auth_error(exc):
                            raise STTProviderError(
                                self.name, f"Groq authentication failed: {exc}"
                            ) from exc
                        if _is_model_missing(exc):
                            break
                        if _is_retryable(exc):
                            retry_after = _header_value(exc, "retry-after")
                            try:
                                delay = (
                                    float(retry_after)
                                    if retry_after is not None
                                    else 3 * (2**attempt)
                                )
                            except ValueError:
                                delay = 3 * (2**attempt)
                            delay = min(35.0, max(1.0, delay + random.uniform(0, 0.5)))
                            if attempt + 1 < self.max_retries:
                                await asyncio.sleep(delay)
                                continue
                            break
                        break
        finally:
            try:
                await client.close()
            except Exception:
                pass
        raise STTProviderError(self.name, "; ".join(errors[-3:]) or "Groq STT failed")

    def health(self) -> dict[str, Any]:
        return {"configured": bool(self.api_key), "models": self.models}


class LocalFasterWhisperProvider:
    name = "local_whisper"
    _model_lock = threading.Lock()
    _models: dict[tuple[str, str, str, str], Any] = {}

    def __init__(self) -> None:
        self.model = os.getenv("LOCAL_WHISPER_MODEL", "small")
        self.device_env = (os.getenv("LOCAL_WHISPER_DEVICE", "auto") or "auto").lower()
        self.compute_env = (
            os.getenv("LOCAL_WHISPER_COMPUTE_TYPE", "auto") or "auto"
        ).lower()
        self.beam_size = _env_int("LOCAL_WHISPER_BEAM_SIZE", 5)
        self.cpu_threads = _env_int("LOCAL_WHISPER_CPU_THREADS", 6)
        self.vad_filter = _env_bool("LOCAL_WHISPER_VAD_FILTER", True)
        model_dir = os.getenv("LOCAL_WHISPER_MODEL_DIR")
        self.model_dir = Path(model_dir) if model_dir else None
        self.batch_size = _env_int("LOCAL_WHISPER_BATCH_SIZE", 1)
        self.num_workers = _env_int("LOCAL_WHISPER_NUM_WORKERS", 1)

    def _import(self):
        _register_cuda_dll_dirs()
        import faster_whisper  # noqa: F401
        import ctranslate2

        return faster_whisper, ctranslate2

    def _cuda_count(self) -> int:
        try:
            import ctranslate2

            return int(ctranslate2.get_cuda_device_count())
        except Exception:
            return 0

    def is_available(self) -> bool:
        try:
            self._import()
            return True
        except Exception:
            return False

    def _resolve_device(self) -> tuple[str, str]:
        if self.device_env in {"cpu", "cuda"}:
            device = self.device_env
        else:
            device = "cuda" if self._cuda_count() > 0 else "cpu"
        if self.compute_env != "auto":
            compute = self.compute_env
        else:
            compute = "int8_float16" if device == "cuda" else "int8"
        return device, compute

    def _get_model(self, device: str, compute: str):
        faster_whisper, _ = self._import()
        key = (self.model, device, compute, str(self.model_dir or ""))
        with self._model_lock:
            cached = self._models.get(key)
            if cached is not None:
                return cached
            kwargs: dict[str, Any] = {
                "device": device,
                "compute_type": compute,
                "cpu_threads": self.cpu_threads,
                "num_workers": self.num_workers,
            }
            if self.model_dir is not None:
                self.model_dir.mkdir(parents=True, exist_ok=True)
                kwargs["download_root"] = str(self.model_dir)
            model = faster_whisper.WhisperModel(self.model, **kwargs)
            self._models[key] = model
            return model

    def _clear_models(self) -> None:
        with self._model_lock:
            self._models.clear()
        gc.collect()
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass

    def _transcribe_sync(self, path: str, language: str, prompt: str) -> dict[str, Any]:
        device, compute = self._resolve_device()
        last_error: Exception | None = None
        attempts = [(device, compute)]
        if device == "cuda":
            attempts.append(("cpu", "int8"))
        for attempt_device, attempt_compute in attempts:
            try:
                model = self._get_model(attempt_device, attempt_compute)
                lang = language if language in {"vi", "en"} else None
                segments_iter, info = model.transcribe(
                    path,
                    language=lang,
                    beam_size=self.beam_size,
                    vad_filter=self.vad_filter,
                    initial_prompt=prompt or None,
                    condition_on_previous_text=False,
                )
                segments = []
                texts = []
                for seg in segments_iter:
                    text = (seg.text or "").strip()
                    if text:
                        texts.append(text)
                        segments.append(
                            {
                                "start": float(seg.start),
                                "end": float(seg.end),
                                "text": text,
                                "speaker": "Speaker 1",
                            }
                        )
                return {
                    "text": " ".join(texts).strip(),
                    "segments": segments,
                    "language": getattr(info, "language", None) or lang,
                    "provider": self.name,
                    "model": self.model,
                    "device": attempt_device,
                    "compute_type": attempt_compute,
                }
            except Exception as exc:  # noqa: BLE001 - CUDA failures must fall back to CPU
                last_error = exc
                logger.warning(
                    "Local faster-whisper failed on %s/%s: %s",
                    attempt_device,
                    attempt_compute,
                    exc,
                )
                if attempt_device == "cuda":
                    self._clear_models()
                    continue
        raise STTProviderError(self.name, str(last_error or "faster-whisper failed"))

    async def transcribe_chunk(
        self,
        path: str,
        *,
        language: str = "auto",
        prompt: str = "",
        vocabulary_hint: str = "",
    ) -> dict[str, Any]:
        if not self.is_available():
            raise STTProviderError(self.name, "faster-whisper is not installed")
        return await asyncio.to_thread(self._transcribe_sync, path, language, prompt)

    def health(self) -> dict[str, Any]:
        device, compute = self._resolve_device()
        installed = self.is_available()
        return {
            "installed": installed,
            "model": self.model,
            "model_cached": _model_cached_locally(self.model, self.model_dir),
            "device": device if installed else None,
            "compute_type": compute if installed else None,
            "cuda_device_count": self._cuda_count(),
        }


class LocalZipformerProvider:
    name = "local_zipformer"
    _lock = threading.Lock()
    _recognizers: dict[tuple[str, int], Any] = {}

    def __init__(self) -> None:
        self.model_name = os.getenv("LOCAL_ZIPFORMER_MODEL", DEFAULT_ZIPFORMER_MODEL)
        raw_dir = os.getenv("LOCAL_ZIPFORMER_MODEL_DIR")
        self.model_dir = (
            Path(raw_dir) if raw_dir else _default_models_dir() / self.model_name
        )
        self.num_threads = _env_int("LOCAL_ZIPFORMER_NUM_THREADS", 4)
        self.chunk_seconds = _env_float("LOCAL_ZIPFORMER_CHUNK_SECONDS", 28.0)
        self.sample_rate = 16000

    def is_available(self) -> bool:
        try:
            import sherpa_onnx  # noqa: F401
        except Exception:
            return False
        return all((self.model_dir / f).is_file() for f in ZIPFORMER_FILES)

    def health(self) -> dict[str, Any]:
        try:
            import sherpa_onnx  # noqa: F401

            installed = True
        except Exception:
            installed = False
        return {
            "installed": installed,
            "model": self.model_name,
            "model_cached": all(
                (self.model_dir / f).is_file() for f in ZIPFORMER_FILES
            ),
            "model_dir": str(self.model_dir),
        }

    def _get_recognizer(self):
        import sherpa_onnx

        key = (str(self.model_dir), self.num_threads)
        with self._lock:
            rec = self._recognizers.get(key)
            if rec is not None:
                return rec
            rec = sherpa_onnx.OfflineRecognizer.from_transducer(
                tokens=str(self.model_dir / "tokens.txt"),
                encoder=str(self.model_dir / "encoder.int8.onnx"),
                decoder=str(self.model_dir / "decoder.onnx"),
                joiner=str(self.model_dir / "joiner.int8.onnx"),
                num_threads=self.num_threads,
                sample_rate=self.sample_rate,
                feature_dim=80,
                decoding_method="greedy_search",
                provider="cpu",
            )
            self._recognizers[key] = rec
            return rec

    def _transcribe_sync(self, path: str, language: str, prompt: str) -> dict[str, Any]:
        if not self.is_available():
            raise STTProviderError(
                self.name,
                f"Zipformer model is not downloaded at {self.model_dir} (run scripts/download_local_model.py --provider zipformer)",
            )
        import numpy as np
        import soundfile as sf

        samples, sample_rate = sf.read(path, dtype="float32", always_2d=False)
        if getattr(samples, "ndim", 1) > 1:
            samples = samples.mean(axis=1)
        if sample_rate != self.sample_rate:
            duration = len(samples) / float(sample_rate)
            target_len = max(1, int(round(duration * self.sample_rate)))
            x_old = np.linspace(0.0, 1.0, num=len(samples), endpoint=False)
            x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
            samples = np.interp(x_new, x_old, samples).astype(np.float32)
        samples = np.asarray(samples, dtype=np.float32)
        recognizer = self._get_recognizer()
        duration = len(samples) / float(self.sample_rate)
        if duration <= 0:
            return {
                "text": "",
                "segments": [],
                "language": "vi",
                "provider": self.name,
                "model": self.model_name,
                "device": "cpu",
            }
        chunk_len = max(5.0, self.chunk_seconds) * self.sample_rate
        step = int(chunk_len)
        all_text: list[str] = []
        segments: list[dict[str, Any]] = []
        for start in range(0, len(samples), step):
            piece = samples[start : start + step]
            if len(piece) < 1600:
                continue
            stream = recognizer.create_stream()
            stream.accept_waveform(self.sample_rate, piece)
            recognizer.decode_stream(stream)
            result = stream.result
            text = (getattr(result, "text", "") or "").strip()
            if text:
                all_text.append(text)
            offset = start / float(self.sample_rate)
            tokens = list(getattr(result, "tokens", []) or [])
            timestamps = list(getattr(result, "timestamps", []) or [])
            if tokens:
                buf = []
                seg_start = offset
                seg_end = offset
                for idx, tok in enumerate(tokens):
                    ts = float(timestamps[idx]) if idx < len(timestamps) else None
                    if ts is not None and ts >= 0:
                        if not buf:
                            seg_start = offset + ts
                        seg_end = offset + ts
                    buf.append(str(tok))
                if buf:
                    segments.append(
                        {
                            "start": round(seg_start, 2),
                            "end": round(max(seg_end, seg_start), 2),
                            "text": text,
                            "speaker": "Speaker 1",
                        }
                    )
            else:
                segments.append(
                    {
                        "start": round(offset, 2),
                        "end": round(offset + len(piece) / float(self.sample_rate), 2),
                        "text": text,
                        "speaker": "Speaker 1",
                    }
                )
        return {
            "text": " ".join(all_text).strip(),
            "segments": segments,
            "language": "vi",
            "provider": self.name,
            "model": self.model_name,
            "device": "cpu",
        }

    async def transcribe_chunk(
        self,
        path: str,
        *,
        language: str = "auto",
        prompt: str = "",
        vocabulary_hint: str = "",
    ) -> dict[str, Any]:
        if not self.is_available():
            raise STTProviderError(
                self.name, "Zipformer model or sherpa_onnx is not available"
            )
        return await asyncio.to_thread(self._transcribe_sync, path, language, prompt)


PROVIDER_CLASSES = {
    "groq": GroqWhisperProvider,
    "local_whisper": LocalFasterWhisperProvider,
    "local": LocalFasterWhisperProvider,
    "local_zipformer": LocalZipformerProvider,
    "zipformer": LocalZipformerProvider,
}


def provider_order() -> list[str]:
    raw = os.getenv("STT_PROVIDER_ORDER", "")
    names = [x.strip() for x in raw.split(",") if x.strip()] or list(
        DEFAULT_PROVIDER_ORDER
    )
    return names


def build_provider(name: str):
    cls = PROVIDER_CLASSES.get(name)
    if cls is None:
        raise ValueError(f"Unknown STT provider: {name}")
    return cls()


async def transcribe_chunk_with_fallback(
    path: str,
    *,
    language: str = "auto",
    prompt: str = "",
    vocabulary_hint: str = "",
    order: list[str] | None = None,
) -> dict[str, Any]:
    names = order or provider_order()
    errors: list[str] = []
    empty_result: dict[str, Any] | None = None
    for name in names:
        try:
            provider = build_provider(name)
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{name}: {exc}")
            continue
        if not provider.is_available():
            errors.append(f"{name}: unavailable")
            continue
        try:
            result = await provider.transcribe_chunk(
                path, language=language, prompt=prompt, vocabulary_hint=vocabulary_hint
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("STT provider %s failed: %s", name, exc)
            errors.append(f"{name}: {exc}")
            continue
        if result.get("text") or result.get("segments"):
            return result
        empty_result = result
    if empty_result is not None:
        return empty_result
    raise TranscriptionUnavailable(
        "; ".join(errors[-4:]) or "No STT provider available"
    )


def _gpu_info() -> dict[str, Any]:
    info: dict[str, Any] = {
        "available": False,
        "name": None,
        "vram_total_mb": None,
        "vram_free_mb": None,
    }
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,memory.free",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        line = (
            (proc.stdout or "").strip().splitlines()[0]
            if proc.stdout and proc.stdout.strip()
            else ""
        )
        if line:
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 3:
                info = {
                    "available": True,
                    "name": parts[0],
                    "vram_total_mb": int(float(parts[1])),
                    "vram_free_mb": int(float(parts[2])),
                }
                return info
    except Exception:
        pass
    try:
        import ctranslate2

        count = int(ctranslate2.get_cuda_device_count())
        if count > 0:
            info["available"] = True
    except Exception:
        pass
    return info


def get_stt_health() -> dict[str, Any]:
    names = provider_order()
    health: dict[str, Any] = {
        "order": names,
        "groq_configured": bool(
            os.getenv("GROQ_API_KEY") or os.getenv("OPENAI_API_KEY")
        ),
    }
    try:
        health["groq_models"] = GroqWhisperProvider().health()["models"]
    except Exception:
        health["groq_models"] = list(DEFAULT_GROQ_MODELS)
    try:
        health["gpu"] = _gpu_info()
    except Exception:
        health["gpu"] = {"available": False}
    try:
        health["local_whisper"] = LocalFasterWhisperProvider().health()
    except Exception as exc:
        health["local_whisper"] = {"installed": False, "error": str(exc)[:200]}
    try:
        health["local_zipformer"] = LocalZipformerProvider().health()
    except Exception as exc:
        health["local_zipformer"] = {"installed": False, "error": str(exc)[:200]}
    return health
