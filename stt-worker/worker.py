"""Local STT worker HTTP sidecar (stdlib ``http.server``).

Endpoints (bound to loopback only, default ``127.0.0.1:8765``):
  GET  /health     -> worker + provider + GPU status (always open)
  POST /transcribe -> {"audioPath", "language", "prompt", "vocabularyHint",
                       "model"?, "device"?, "computeType"?, "provider"?}
  POST /warmup     -> preload model (optional {"provider", "model", "device", "computeType"})
  POST /unload     -> release loaded models

Run:  python stt-worker/worker.py
"""

from __future__ import annotations

import argparse
import dataclasses
import hmac
import json
import logging
import math
import re
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

import model_manager
from config import (
    ALLOWED_COMPUTE_TYPES,
    ALLOWED_DEVICES,
    ALLOWED_LANGUAGES,
    LOOPBACK_HOSTS,
    WORKER_VERSION,
    WorkerConfig,
)
from providers import (
    PROVIDER_NAMES,
    ProviderError,
    ProviderUnavailable,
    build_providers,
    transcribe_with_fallback,
    unload_all,
    warmup_provider,
)
from providers.faster_whisper_gpu import cuda_device_count

logger = logging.getLogger("stt_worker")

MAX_BODY_BYTES = 1024 * 1024
MAX_PROMPT_CHARS = 4000
MAX_VOCAB_CHARS = 2000
_MODEL_NAME_RE = re.compile(
    r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(/[A-Za-z0-9][A-Za-z0-9._-]{0,99})?$"
)


class ApiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
            "level": record.levelname.lower(),
            "logger": record.name,
            "msg": record.getMessage(),
        }
        fields = getattr(record, "fields", None)
        if isinstance(fields, dict):
            payload.update(fields)
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        return json.dumps(payload, ensure_ascii=False)


def configure_logging(level: int = logging.INFO) -> None:
    root = logging.getLogger()
    root.setLevel(level)
    for handler in list(root.handlers):
        root.removeHandler(handler)
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(JsonFormatter())
    root.addHandler(handler)


def probe_environment() -> dict[str, Any]:
    """Collect GPU/CUDA facts once at startup so /health stays fast."""
    gpu: dict[str, Any] = {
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
            timeout=2,
            check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        lines = [
            line for line in (proc.stdout or "").strip().splitlines() if line.strip()
        ]
        if lines:
            parts = [part.strip() for part in lines[0].split(",")]
            if len(parts) >= 3:
                gpu = {
                    "available": True,
                    "name": parts[0],
                    "vram_total_mb": int(float(parts[1])),
                    "vram_free_mb": int(float(parts[2])),
                }
    except Exception:
        logger.debug("nvidia-smi probe failed", exc_info=True)
    cuda_count = 0
    try:
        cuda_count = int(cuda_device_count())
    except Exception:  # noqa: BLE001 - CUDA probe is best effort
        cuda_count = 0
    if cuda_count > 0 and not gpu["available"]:
        gpu["available"] = True
    return {"gpu": gpu, "cuda_device_count": cuda_count}


def _normalize_gpu(raw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "available": False,
        "name": None,
        "vram_total_mb": None,
        "vram_free_mb": None,
    }
    if isinstance(raw, dict):
        base.update(
            {
                "available": bool(raw.get("available")),
                "name": raw.get("name"),
                "vram_total_mb": raw.get("vram_total_mb"),
                "vram_free_mb": raw.get("vram_free_mb"),
            }
        )
    return base


def _to_float(value: Any) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(number):
        return 0.0
    return number


def _choice(
    value: Any, name: str, allowed: tuple[str, ...], default: str | None
) -> str | None:
    if value is None:
        return default
    if not isinstance(value, str):
        raise ApiError(400, f"{name} must be a string")
    cleaned = value.strip().lower()
    if cleaned == "":
        return default
    if cleaned not in allowed:
        raise ApiError(400, f"{name} must be one of: {', '.join(allowed)}")
    return cleaned


def _text(value: Any, name: str, max_chars: int) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ApiError(400, f"{name} must be a string")
    if len(value) > max_chars:
        raise ApiError(400, f"{name} exceeds {max_chars} characters")
    return value.strip()


def _validate_model(value: Any) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ApiError(400, "model must be a string")
    cleaned = value.strip()
    if not cleaned:
        return None
    if ".." in cleaned or not _MODEL_NAME_RE.match(cleaned):
        raise ApiError(400, "model contains unsupported characters")
    return cleaned


class WorkerApp:
    """Request handling independent from the HTTP transport (testable)."""

    def __init__(
        self,
        config: WorkerConfig | None = None,
        providers: dict[str, Any] | None = None,
        environment: dict[str, Any] | None = None,
    ) -> None:
        self.config = config or WorkerConfig.from_env()
        self.providers = (
            providers if providers is not None else build_providers(self.config)
        )
        self.environment = (
            environment if environment is not None else probe_environment()
        )
        self.started_at = time.time()
        self._transcribe_lock = threading.Lock()

    def _providers_health(self) -> dict[str, Any]:
        health: dict[str, Any] = {}
        for name, provider in self.providers.items():
            try:
                health[name] = provider.health()
            except Exception as exc:  # noqa: BLE001 - health must not crash
                logger.warning("Health check failed for %s: %s", name, exc)
                health[name] = {"installed": False, "error": str(exc)[:200]}
        return health

    def health(self) -> dict[str, Any]:
        provider_health = self._providers_health()
        cuda_count = 0
        try:
            cuda_count = int(self.environment.get("cuda_device_count") or 0)
        except (TypeError, ValueError):
            cuda_count = 0
        gpu = _normalize_gpu(self.environment.get("gpu"))

        local_whisper = provider_health.get("local_whisper")
        if not isinstance(local_whisper, dict):
            local_whisper = {
                "installed": False,
                "model": self.config.whisper_model,
                "model_cached": False,
                "device": None,
                "compute_type": None,
                "cuda_device_count": cuda_count,
            }
        local_zipformer = provider_health.get("local_zipformer")
        if not isinstance(local_zipformer, dict):
            local_zipformer = {
                "installed": False,
                "model": self.config.zipformer_model,
                "model_cached": False,
                "model_dir": str(
                    model_manager.zipformer_model_dir(
                        self.config.zipformer_model, self.config.zipformer_model_dir
                    )
                ),
            }

        loaded_models = [
            name
            for name, info in provider_health.items()
            if isinstance(info, dict) and info.get("loaded")
        ]
        device = local_whisper.get("device") or ("cuda" if cuda_count > 0 else "cpu")
        compute_type = local_whisper.get("compute_type") or (
            "int8_float16" if device == "cuda" else "int8"
        )
        return {
            "status": "ok",
            "ok": True,
            "ready": True,
            "version": WORKER_VERSION,
            "uptime_seconds": round(time.time() - self.started_at, 3),
            "device": device,
            "compute_type": compute_type,
            "cuda": {"available": cuda_count > 0, "device_count": cuda_count},
            "gpu": gpu,
            "local_whisper": local_whisper,
            "local_zipformer": local_zipformer,
            "providers": list(self.providers.keys()),
            "provider_order": list(self.config.provider_order),
            "loaded_models": loaded_models,
            "models_dir": str(model_manager.default_models_dir()),
            "allow_download": self.config.allow_download,
        }

    def _parse_audio_path(self, payload: dict[str, Any]) -> str:
        raw = payload.get("audioPath")
        if not isinstance(raw, str) or not raw.strip():
            raise ApiError(400, "audioPath is required")
        audio_path = Path(raw.strip()).expanduser()
        if not audio_path.is_file():
            raise ApiError(400, "audioPath does not exist or is not a file")
        try:
            size = audio_path.stat().st_size
        except OSError:
            raise ApiError(400, "audioPath is not readable") from None
        if size <= 0:
            raise ApiError(400, "audioPath file is empty")
        return str(audio_path)

    def _parse_transcribe(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ApiError(400, "Request body must be a JSON object")
        audio_path = self._parse_audio_path(payload)
        language = _choice(
            payload.get("language"), "language", ALLOWED_LANGUAGES, "auto"
        )
        prompt = _text(payload.get("prompt"), "prompt", MAX_PROMPT_CHARS)
        vocabulary = _text(
            payload.get("vocabularyHint"), "vocabularyHint", MAX_VOCAB_CHARS
        )
        combined_prompt = f"{prompt} {vocabulary}".strip() if vocabulary else prompt
        if len(combined_prompt) > MAX_PROMPT_CHARS:
            combined_prompt = combined_prompt[:MAX_PROMPT_CHARS]
        model = _validate_model(payload.get("model"))
        device = _choice(payload.get("device"), "device", ALLOWED_DEVICES, None)
        compute_raw = (
            payload.get("computeType")
            if "computeType" in payload
            else payload.get("compute_type")
        )
        compute_type = _choice(compute_raw, "computeType", ALLOWED_COMPUTE_TYPES, None)
        provider = _choice(
            payload.get("provider"), "provider", ("auto",) + PROVIDER_NAMES, "auto"
        )
        return {
            "audio_path": audio_path,
            "language": language or "auto",
            "prompt": combined_prompt,
            "model": model,
            "device": device,
            "compute_type": compute_type,
            "provider": provider or "auto",
        }

    def transcribe(self, payload: Any) -> dict[str, Any]:
        params = self._parse_transcribe(payload)
        order = (
            list(self.config.provider_order)
            if params["provider"] == "auto"
            else [params["provider"]]
        )
        started = time.perf_counter()
        with self._transcribe_lock:
            result = transcribe_with_fallback(
                self.providers,
                order,
                params["audio_path"],
                language=params["language"],
                prompt=params["prompt"],
                model=params["model"],
                device=params["device"],
                compute_type=params["compute_type"],
            )
        elapsed_ms = round((time.perf_counter() - started) * 1000)
        raw_segments = result.get("segments")
        segments: list[dict[str, Any]] = []
        if isinstance(raw_segments, list):
            for raw in raw_segments:
                if not isinstance(raw, dict):
                    continue
                text = str(raw.get("text") or "").strip()
                if not text:
                    continue
                segments.append(
                    {
                        "start": round(_to_float(raw.get("start")), 2),
                        "end": round(_to_float(raw.get("end")), 2),
                        "text": text,
                        "speaker": str(raw.get("speaker") or "Speaker 1"),
                    }
                )
        language = result.get("language")
        if not language and params["language"] in {"vi", "en"}:
            language = params["language"]
        response: dict[str, Any] = {
            "ok": True,
            "text": str(result.get("text") or "").strip(),
            "segments": segments,
            "language": language,
            "provider": result.get("provider") or order[0],
            "model": result.get("model") or params["model"],
            "device": result.get("device"),
            "elapsedMs": elapsed_ms,
        }
        if result.get("compute_type"):
            response["computeType"] = result["compute_type"]
        return response

    def warmup(self, payload: Any) -> dict[str, Any]:
        if payload is None:
            payload = {}
        if not isinstance(payload, dict):
            raise ApiError(400, "Request body must be a JSON object")
        provider = _choice(payload.get("provider"), "provider", PROVIDER_NAMES, None)
        model = _validate_model(payload.get("model"))
        device = _choice(payload.get("device"), "device", ALLOWED_DEVICES, None)
        compute_raw = (
            payload.get("computeType")
            if "computeType" in payload
            else payload.get("compute_type")
        )
        compute_type = _choice(compute_raw, "computeType", ALLOWED_COMPUTE_TYPES, None)
        started = time.perf_counter()
        with self._transcribe_lock:
            info = warmup_provider(
                self.providers,
                self.config.provider_order,
                provider_name=provider,
                model=model,
                device=device,
                compute_type=compute_type,
            )
        return {
            "ok": True,
            **info,
            "elapsedMs": round((time.perf_counter() - started) * 1000),
        }

    def unload(self) -> dict[str, Any]:
        with self._transcribe_lock:
            unloaded = unload_all(self.providers)
        return {"ok": True, "unloaded": unloaded, "loaded_models": []}

    def shutdown(self) -> None:
        try:
            with self._transcribe_lock:
                unload_all(self.providers)
        except Exception:
            logger.debug("Provider unload during shutdown failed", exc_info=True)


class WorkerHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], app: WorkerApp):
        self.app = app
        super().__init__(server_address, WorkerRequestHandler)


class WorkerRequestHandler(BaseHTTPRequestHandler):
    server_version = f"stt-worker/{WORKER_VERSION}"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    server: WorkerHTTPServer

    def log_message(self, fmt: str, *args: Any) -> None:
        logger.info(
            "request",
            extra={"fields": {"client": self.client_address[0], "detail": fmt % args}},
        )

    def _send_json(
        self,
        status: int,
        payload: dict[str, Any],
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        if status >= 400:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _is_authorized(self) -> bool:
        token = self.server.app.config.token
        if not token:
            return True
        header_token = self.headers.get("x-stt-token")
        if header_token and hmac.compare_digest(header_token.strip(), token):
            return True
        auth = self.headers.get("Authorization", "")
        if auth.lower().startswith("bearer "):
            candidate = auth[7:].strip()
            if hmac.compare_digest(candidate, token):
                return True
        return False

    def _read_json(self, required: bool) -> Any:
        if (self.headers.get("Transfer-Encoding") or "").lower() == "chunked":
            raise ApiError(411, "Content-Length required")
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            length = 0
        else:
            try:
                length = int(raw_length)
            except ValueError:
                raise ApiError(400, "Invalid Content-Length") from None
        if length < 0:
            raise ApiError(400, "Invalid Content-Length")
        if length > MAX_BODY_BYTES:
            raise ApiError(413, "Request body too large")
        raw = self.rfile.read(length) if length > 0 else b""
        if not raw.strip():
            if required:
                raise ApiError(400, "Request body must be a JSON object")
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ApiError(400, "Request body must be valid JSON") from None
        if not isinstance(data, dict):
            raise ApiError(400, "Request body must be a JSON object")
        return data

    def _dispatch(self, method: str) -> None:
        path = urlsplit(self.path).path or "/"
        if path != "/" and path.endswith("/"):
            path = path.rstrip("/")
        try:
            if path == "/health":
                if method != "GET":
                    self._send_json(
                        405, {"error": "Method not allowed"}, {"Allow": "GET"}
                    )
                    return
                self._send_json(200, self.server.app.health())
                return
            if path in ("/transcribe", "/warmup", "/unload"):
                if method != "POST":
                    self._send_json(
                        405, {"error": "Method not allowed"}, {"Allow": "POST"}
                    )
                    return
                if not self._is_authorized():
                    self._send_json(401, {"error": "Unauthorized"})
                    return
                app = self.server.app
                if path == "/transcribe":
                    payload = self._read_json(required=True)
                    result = app.transcribe(payload)
                elif path == "/warmup":
                    payload = self._read_json(required=False)
                    result = app.warmup(payload)
                else:
                    self._read_json(required=False)
                    result = app.unload()
                self._send_json(200, result)
                return
            self._send_json(404, {"error": "Not found"})
        except ApiError as exc:
            self._send_json(exc.status, {"error": exc.message})
        except ProviderUnavailable as exc:
            logger.warning("STT unavailable: %s", exc)
            self._send_json(
                503, {"error": str(exc)[:500] or "STT provider unavailable"}
            )
        except ProviderError as exc:
            logger.warning("STT provider failed: %s", exc)
            self._send_json(
                500, {"error": str(exc)[:500] or "STT transcription failed"}
            )
        except (BrokenPipeError, ConnectionResetError):
            logger.info("Client disconnected before response")
        except Exception as exc:
            logger.exception("Unhandled worker error: %s", type(exc).__name__)
            try:
                self._send_json(500, {"error": "Internal worker error"})
            except Exception:
                logger.debug("Failed to send error response", exc_info=True)

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_PATCH(self) -> None:
        self._dispatch("PATCH")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")


def create_server(
    app: WorkerApp, host: str | None = None, port: int | None = None
) -> WorkerHTTPServer:
    bind_host = host or app.config.host
    if bind_host.lower() not in LOOPBACK_HOSTS:
        raise ValueError(
            "Worker can only bind to loopback (127.0.0.1 or localhost); "
            f"got {bind_host!r}"
        )
    bind_port = app.config.port if port is None else port
    return WorkerHTTPServer((bind_host, bind_port), app)


def main(argv: list[str] | None = None) -> int:
    configure_logging()
    parser = argparse.ArgumentParser(description="Local STT worker HTTP sidecar")
    parser.add_argument(
        "--host", default=None, help="override STT_WORKER_HOST (loopback only)"
    )
    parser.add_argument(
        "--port", type=int, default=None, help="override STT_WORKER_PORT"
    )
    args = parser.parse_args(argv)
    try:
        config = WorkerConfig.from_env()
        if args.host is not None or args.port is not None:
            overrides: dict[str, Any] = {}
            if args.host is not None:
                overrides["host"] = args.host
            if args.port is not None:
                overrides["port"] = args.port
            config = dataclasses.replace(config, **overrides)
            if config.host.lower() not in LOOPBACK_HOSTS:
                raise ValueError(
                    "Worker host must be loopback (127.0.0.1 or localhost); "
                    f"got {config.host!r}"
                )
            if not 1 <= config.port <= 65535:
                raise ValueError(
                    f"Worker port must be between 1 and 65535; got {config.port}"
                )
    except ValueError as exc:
        logger.error("Invalid configuration: %s", exc)
        return 2
    try:
        app = WorkerApp(config)
        server = create_server(app)
    except Exception as exc:  # noqa: BLE001 - startup failure should exit cleanly
        logger.error("Failed to start worker: %s", exc)
        return 1

    logger.info(
        "stt-worker listening on http://%s:%d",
        config.host,
        config.port,
        extra={
            "fields": {
                "version": WORKER_VERSION,
                "token_required": bool(config.token),
                "provider_order": list(config.provider_order),
                "models_dir": str(model_manager.default_models_dir()),
            }
        },
    )
    stop_requested = threading.Event()

    def _handle_signal(signum: int, _frame: Any) -> None:
        if stop_requested.is_set():
            return
        stop_requested.set()
        logger.info("Shutdown signal received: %s", signum)
        threading.Thread(target=server.shutdown, daemon=True).start()

    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is None:
            continue
        try:
            signal.signal(sig, _handle_signal)
        except (ValueError, OSError):
            pass
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        app.shutdown()
        logger.info("stt-worker stopped")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
