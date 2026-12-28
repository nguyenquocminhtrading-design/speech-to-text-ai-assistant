"""Environment-driven configuration for the local STT worker."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from model_manager import DEFAULT_ZIPFORMER_MODEL

WORKER_VERSION = "1.0.0"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
LOOPBACK_HOSTS = {"127.0.0.1", "localhost"}
ALLOWED_LANGUAGES = ("vi", "en", "auto")
ALLOWED_DEVICES = ("auto", "cuda", "cpu")
ALLOWED_COMPUTE_TYPES = (
    "auto",
    "int8",
    "int8_float32",
    "int8_float16",
    "int8_bfloat16",
    "int16",
    "float16",
    "float32",
    "bfloat16",
)
ALLOWED_PROVIDERS = ("local_whisper", "local_zipformer")
DEFAULT_PROVIDER_ORDER = ("local_whisper", "local_zipformer")


def env_int(env: dict[str, str], name: str, default: int) -> int:
    raw = env.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return int(raw.strip())
    except (TypeError, ValueError):
        return default


def env_float(env: dict[str, str], name: str, default: float) -> float:
    raw = env.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return float(raw.strip())
    except (TypeError, ValueError):
        return default


def env_bool(env: dict[str, str], name: str, default: bool) -> bool:
    raw = env.get(name)
    if raw is None:
        return default
    return raw.strip().lower() not in {"0", "false", "no", "off"}


def _optional_path(raw: str) -> Path | None:
    cleaned = raw.strip()
    return Path(cleaned).expanduser() if cleaned else None


@dataclass(frozen=True)
class WorkerConfig:
    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    token: str = ""
    allow_download: bool = False
    provider_order: tuple[str, ...] = DEFAULT_PROVIDER_ORDER
    whisper_model: str = "small"
    whisper_model_dir: Path | None = None
    whisper_device: str = "auto"
    whisper_compute_type: str = "auto"
    whisper_beam_size: int = 5
    whisper_cpu_threads: int = 6
    whisper_vad_filter: bool = True
    whisper_num_workers: int = 1
    zipformer_model: str = DEFAULT_ZIPFORMER_MODEL
    zipformer_model_dir: Path | None = None
    zipformer_num_threads: int = 4
    zipformer_chunk_seconds: float = 28.0

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> WorkerConfig:
        values = os.environ if env is None else env

        host = (values.get("STT_WORKER_HOST") or DEFAULT_HOST).strip() or DEFAULT_HOST
        if host.lower() not in LOOPBACK_HOSTS:
            raise ValueError(
                "STT_WORKER_HOST must be a loopback address (127.0.0.1 or localhost); "
                f"got {host!r}"
            )

        port = env_int(values, "STT_WORKER_PORT", DEFAULT_PORT)
        if not 1 <= port <= 65535:
            raise ValueError(f"STT_WORKER_PORT must be between 1 and 65535; got {port}")

        raw_order = values.get("STT_WORKER_PROVIDER_ORDER", "")
        names = tuple(part.strip() for part in raw_order.split(",") if part.strip())
        order = names or DEFAULT_PROVIDER_ORDER
        unknown = [name for name in order if name not in ALLOWED_PROVIDERS]
        if unknown:
            raise ValueError(
                f"STT_WORKER_PROVIDER_ORDER contains unknown providers: {unknown}; "
                f"allowed: {', '.join(ALLOWED_PROVIDERS)}"
            )

        device = (values.get("LOCAL_WHISPER_DEVICE", "auto") or "auto").strip().lower()
        if device not in ALLOWED_DEVICES:
            raise ValueError(
                f"LOCAL_WHISPER_DEVICE must be one of {ALLOWED_DEVICES}; got {device!r}"
            )
        compute_type = (
            (values.get("LOCAL_WHISPER_COMPUTE_TYPE", "auto") or "auto").strip().lower()
        )
        if compute_type not in ALLOWED_COMPUTE_TYPES:
            raise ValueError(
                "LOCAL_WHISPER_COMPUTE_TYPE must be one of "
                f"{ALLOWED_COMPUTE_TYPES}; got {compute_type!r}"
            )

        whisper_model = (
            values.get("LOCAL_WHISPER_MODEL", "small") or "small"
        ).strip() or "small"
        zipformer_model = (
            values.get("LOCAL_ZIPFORMER_MODEL", DEFAULT_ZIPFORMER_MODEL)
            or DEFAULT_ZIPFORMER_MODEL
        ).strip() or DEFAULT_ZIPFORMER_MODEL

        beam_size = max(1, env_int(values, "LOCAL_WHISPER_BEAM_SIZE", 5))
        cpu_threads = max(1, env_int(values, "LOCAL_WHISPER_CPU_THREADS", 6))
        num_workers = max(1, env_int(values, "LOCAL_WHISPER_NUM_WORKERS", 1))
        zipformer_threads = max(1, env_int(values, "LOCAL_ZIPFORMER_NUM_THREADS", 4))
        chunk_seconds = max(
            5.0, env_float(values, "LOCAL_ZIPFORMER_CHUNK_SECONDS", 28.0)
        )

        return cls(
            host=host,
            port=port,
            token=(values.get("STT_WORKER_TOKEN") or "").strip(),
            allow_download=env_bool(values, "STT_WORKER_ALLOW_DOWNLOAD", False),
            provider_order=order,
            whisper_model=whisper_model,
            whisper_model_dir=_optional_path(values.get("LOCAL_WHISPER_MODEL_DIR", "")),
            whisper_device=device,
            whisper_compute_type=compute_type,
            whisper_beam_size=beam_size,
            whisper_cpu_threads=cpu_threads,
            whisper_vad_filter=env_bool(values, "LOCAL_WHISPER_VAD_FILTER", True),
            whisper_num_workers=num_workers,
            zipformer_model=zipformer_model,
            zipformer_model_dir=_optional_path(
                values.get("LOCAL_ZIPFORMER_MODEL_DIR", "")
            ),
            zipformer_num_threads=zipformer_threads,
            zipformer_chunk_seconds=chunk_seconds,
        )
