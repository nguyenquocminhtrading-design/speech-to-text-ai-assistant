"""Tests for the standalone local STT worker (stdlib unittest, pytest compatible).

Run:
  python -m pytest stt-worker/tests -q
  python -m unittest discover -s stt-worker/tests -p "test_*.py"
"""

from __future__ import annotations

import json
import socket
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

import download_models
import model_manager
import worker
from config import WORKER_VERSION, WorkerConfig
from providers import (
    FasterWhisperProvider,
    ProviderError,
    ProviderUnavailable,
    ZipformerProvider,
)


def http_json(
    url: str,
    *,
    method: str = "GET",
    body: object = None,
    raw_body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 30.0,
) -> tuple[int, object, dict[str, str]]:
    data: bytes | None = None
    hdrs = dict(headers or {})
    if raw_body is not None:
        data = raw_body
    elif body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    elif method in {"POST", "PUT", "PATCH"}:
        data = b""
    request = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = response.read().decode("utf-8")
            parsed = json.loads(payload) if payload else None
            return response.status, parsed, dict(response.headers)
    except urllib.error.HTTPError as exc:
        payload = exc.read().decode("utf-8")
        try:
            parsed = json.loads(payload) if payload else None
        except json.JSONDecodeError:
            parsed = payload
        return exc.code, parsed, dict(exc.headers)


class FakeProvider:
    def __init__(
        self,
        name: str,
        *,
        available: bool = True,
        result: dict | None = None,
        error: Exception | None = None,
        health: dict | None = None,
        warmup_error: Exception | None = None,
    ) -> None:
        self.name = name
        self.available = available
        self.result = result or {
            "text": f"text from {name} ",
            "segments": [{"start": 0.0, "end": 1.25, "text": f"text from {name}"}],
            "language": "vi",
            "provider": name,
            "model": "fake-model",
            "device": "cpu",
        }
        self.error = error
        self.warmup_error = warmup_error
        self.health_info = health or {
            "installed": True,
            "model": "fake-model",
            "model_cached": True,
            "loaded": False,
        }
        self.calls: list[tuple[str, dict | None]] = []
        self.warmup_calls: list[dict] = []
        self.unloaded = 0

    def is_available(self) -> bool:
        self.calls.append(("is_available", None))
        return self.available

    def transcribe(self, path: str, **kwargs: object) -> dict:
        self.calls.append(("transcribe", {"path": path, **kwargs}))
        if self.error is not None:
            raise self.error
        return self.result

    def warmup(self, **kwargs: object) -> dict:
        self.warmup_calls.append(dict(kwargs))
        if self.warmup_error is not None:
            raise self.warmup_error
        return {
            "provider": self.name,
            "model": "fake-model",
            "device": "cpu",
            "compute_type": "int8",
        }

    def unload(self) -> None:
        self.unloaded += 1

    def health(self) -> dict:
        return dict(self.health_info)


def whisper_health(**overrides: object) -> dict:
    base = {
        "installed": True,
        "model": "small",
        "model_cached": True,
        "effective_model": "base",
        "effective_model_cached": True,
        "device": "cuda",
        "compute_type": "int8_float16",
        "cuda_device_count": 1,
        "loaded": False,
        "loaded_models": [],
    }
    base.update(overrides)
    return base


def zipformer_health(**overrides: object) -> dict:
    base = {
        "installed": True,
        "model": model_manager.DEFAULT_ZIPFORMER_MODEL,
        "model_cached": True,
        "model_dir": "C:/fake/models/zipformer",
        "missing_files": [],
        "loaded": False,
    }
    base.update(overrides)
    return base


class WorkerServerTestCase(unittest.TestCase):
    token = ""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.audio = Path(self.tmp.name) / "sample.wav"
        self.audio.write_bytes(b"RIFFfake-wav-bytes")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def make_app(
        self,
        providers: dict | None = None,
        environment: dict | None = None,
        config: WorkerConfig | None = None,
    ) -> worker.WorkerApp:
        if config is None:
            config = WorkerConfig(host="127.0.0.1", port=0, token=self.token)
        if environment is None:
            environment = {
                "gpu": {
                    "available": True,
                    "name": "Fake GPU",
                    "vram_total_mb": 4096,
                    "vram_free_mb": 2048,
                },
                "cuda_device_count": 1,
            }
        if providers is None:
            providers = {
                "local_whisper": FakeProvider("local_whisper", health=whisper_health()),
                "local_zipformer": FakeProvider(
                    "local_zipformer", health=zipformer_health()
                ),
            }
        return worker.WorkerApp(
            config=config, providers=providers, environment=environment
        )

    def start(self, app: worker.WorkerApp) -> tuple[str, worker.WorkerHTTPServer]:
        server = worker.create_server(app, host="127.0.0.1", port=0)
        thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
        )
        thread.start()
        self.addCleanup(self._stop_server, server, thread, app)
        return f"http://127.0.0.1:{server.server_address[1]}", server

    @staticmethod
    def _stop_server(
        server: worker.WorkerHTTPServer,
        thread: threading.Thread,
        app: worker.WorkerApp,
    ) -> None:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)
        app.shutdown()


class HealthAndProtocolTests(WorkerServerTestCase):
    def test_health_matches_node_client_shape(self) -> None:
        self.token = "health-secret-token"
        app = self.make_app()
        base_url, _ = self.start(app)
        status, data, _headers = http_json(base_url + "/health")
        self.assertEqual(status, 200)
        self.assertIsInstance(data, dict)
        self.assertEqual(data["status"], "ok")
        self.assertIs(data["ok"], True)
        self.assertIs(data["ready"], True)
        self.assertEqual(data["version"], WORKER_VERSION)
        self.assertEqual(
            data["gpu"],
            {
                "available": True,
                "name": "Fake GPU",
                "vram_total_mb": 4096,
                "vram_free_mb": 2048,
            },
        )
        self.assertEqual(data["cuda"], {"available": True, "device_count": 1})
        lw = data["local_whisper"]
        for key in (
            "installed",
            "model",
            "model_cached",
            "device",
            "compute_type",
            "cuda_device_count",
            "loaded",
        ):
            self.assertIn(key, lw)
        lz = data["local_zipformer"]
        for key in ("installed", "model", "model_cached", "model_dir", "loaded"):
            self.assertIn(key, lz)
        self.assertEqual(data["device"], "cuda")
        self.assertEqual(data["compute_type"], "int8_float16")
        self.assertEqual(data["loaded_models"], [])
        self.assertIn("models_dir", data)
        self.assertNotIn("health-secret-token", json.dumps(data))

    def test_health_fallback_shape_without_providers(self) -> None:
        app = self.make_app(
            providers={},
            environment={"gpu": {"available": False}, "cuda_device_count": 0},
        )
        base_url, _ = self.start(app)
        status, data, _ = http_json(base_url + "/health")
        self.assertEqual(status, 200)
        self.assertFalse(data["gpu"]["available"])
        self.assertEqual(data["cuda"], {"available": False, "device_count": 0})
        lw = data["local_whisper"]
        self.assertEqual(
            set(lw)
            >= {
                "installed",
                "model",
                "model_cached",
                "device",
                "compute_type",
                "cuda_device_count",
            },
            True,
        )
        self.assertIs(lw["installed"], False)
        self.assertEqual(lw["cuda_device_count"], 0)
        lz = data["local_zipformer"]
        self.assertIs(lz["installed"], False)
        self.assertIn("model_dir", lz)
        self.assertEqual(data["device"], "cpu")
        self.assertEqual(data["compute_type"], "int8")

    def test_transcribe_success_request_and_response_shape(self) -> None:
        whisper = FakeProvider("local_whisper", health=whisper_health())
        zipformer = FakeProvider("local_zipformer", health=zipformer_health())
        app = self.make_app(
            providers={"local_whisper": whisper, "local_zipformer": zipformer}
        )
        base_url, _ = self.start(app)
        status, data, _ = http_json(
            base_url + "/transcribe",
            method="POST",
            body={
                "audioPath": str(self.audio),
                "language": "vi",
                "prompt": "hello",
                "vocabularyHint": "API backend",
                "model": "base",
                "device": "cuda",
                "computeType": "int8_float16",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["text"], "text from local_whisper")
        self.assertEqual(data["provider"], "local_whisper")
        self.assertEqual(data["model"], "fake-model")
        self.assertEqual(data["device"], "cpu")
        self.assertEqual(data["language"], "vi")
        self.assertIsInstance(data["elapsedMs"], int)
        self.assertGreaterEqual(data["elapsedMs"], 0)
        self.assertEqual(len(data["segments"]), 1)
        self.assertEqual(
            data["segments"][0],
            {
                "start": 0.0,
                "end": 1.25,
                "text": "text from local_whisper",
                "speaker": "Speaker 1",
            },
        )
        transcribe_calls = [c for c in whisper.calls if c[0] == "transcribe"]
        self.assertEqual(len(transcribe_calls), 1)
        kwargs = transcribe_calls[0][1]
        self.assertEqual(kwargs["path"], str(self.audio))
        self.assertEqual(kwargs["language"], "vi")
        self.assertEqual(kwargs["prompt"], "hello API backend")
        self.assertEqual(kwargs["model"], "base")
        self.assertEqual(kwargs["device"], "cuda")
        self.assertEqual(kwargs["compute_type"], "int8_float16")
        self.assertEqual([c for c in zipformer.calls if c[0] == "transcribe"], [])

    def test_transcribe_validation_errors(self) -> None:
        whisper = FakeProvider("local_whisper", health=whisper_health())
        app = self.make_app(providers={"local_whisper": whisper})
        base_url, _ = self.start(app)
        empty_file = Path(self.tmp.name) / "empty.wav"
        empty_file.write_bytes(b"")
        missing_file = Path(self.tmp.name) / "missing.wav"
        bad_bodies: list[tuple[str, object, bytes | None]] = [
            ("invalid json", None, b"{bad"),
            ("non-object json", None, b"[1,2]"),
            ("missing audioPath", {}, None),
            ("audioPath wrong type", {"audioPath": 123}, None),
            ("audioPath empty", {"audioPath": "   "}, None),
            ("audioPath nonexistent", {"audioPath": str(missing_file)}, None),
            ("audioPath empty file", {"audioPath": str(empty_file)}, None),
            (
                "invalid language",
                {"audioPath": str(self.audio), "language": "fr"},
                None,
            ),
            (
                "language wrong type",
                {"audioPath": str(self.audio), "language": 5},
                None,
            ),
            ("prompt wrong type", {"audioPath": str(self.audio), "prompt": 7}, None),
            (
                "vocabularyHint wrong type",
                {"audioPath": str(self.audio), "vocabularyHint": ["x"]},
                None,
            ),
            (
                "prompt too long",
                {"audioPath": str(self.audio), "prompt": "a" * 4001},
                None,
            ),
            (
                "vocab too long",
                {"audioPath": str(self.audio), "vocabularyHint": "a" * 2001},
                None,
            ),
            ("invalid device", {"audioPath": str(self.audio), "device": "tpu"}, None),
            (
                "invalid computeType",
                {"audioPath": str(self.audio), "computeType": "magic"},
                None,
            ),
            (
                "invalid model",
                {"audioPath": str(self.audio), "model": "../secret"},
                None,
            ),
            (
                "model wrong type",
                {"audioPath": str(self.audio), "model": 3},
                None,
            ),
            (
                "invalid provider",
                {"audioPath": str(self.audio), "provider": "groq"},
                None,
            ),
        ]
        for label, body, raw in bad_bodies:
            with self.subTest(label=label):
                status, data, _ = http_json(
                    base_url + "/transcribe",
                    method="POST",
                    body=body,
                    raw_body=raw,
                )
                self.assertEqual(status, 400, msg=f"{label}: {data}")
                self.assertIsInstance(data, dict)
                self.assertIn("error", data)
        self.assertEqual([c for c in whisper.calls if c[0] == "transcribe"], [])

    def test_transcribe_oversized_body_returns_413(self) -> None:
        app = self.make_app()
        _base_url, server = self.start(app)
        host, port = "127.0.0.1", server.server_address[1]
        with socket.create_connection((host, port), timeout=5) as sock:
            sock.sendall(
                b"POST /transcribe HTTP/1.1\r\n"
                b"Host: 127.0.0.1\r\n"
                b"Content-Type: application/json\r\n"
                b"Content-Length: 2000000\r\n"
                b"Connection: close\r\n\r\n"
            )
            chunks = []
            while True:
                try:
                    chunk = sock.recv(4096)
                except OSError:
                    break
                if not chunk:
                    break
                chunks.append(chunk)
                if b"Request body too large" in b"".join(chunks):
                    break
            response = b"".join(chunks)
        self.assertTrue(response.startswith(b"HTTP/1.1 413"), msg=response[:120])
        self.assertIn(b"Request body too large", response)

    def test_unknown_path_and_method_errors(self) -> None:
        app = self.make_app()
        base_url, _ = self.start(app)
        status, data, _ = http_json(base_url + "/nope")
        self.assertEqual(status, 404)
        self.assertIn("error", data)

        status, data, headers = http_json(base_url + "/health", method="POST", body={})
        self.assertEqual(status, 405)
        self.assertIn("error", data)
        self.assertEqual(headers.get("Allow"), "GET")

        status, data, headers = http_json(base_url + "/transcribe", method="GET")
        self.assertEqual(status, 405)
        self.assertIn("error", data)
        self.assertEqual(headers.get("Allow"), "POST")

        status, data, _ = http_json(base_url + "/transcribe", method="DELETE")
        self.assertEqual(status, 405)
        self.assertIn("error", data)

    def test_token_auth(self) -> None:
        self.token = "top-secret-token"
        whisper = FakeProvider("local_whisper", health=whisper_health())
        app = self.make_app(providers={"local_whisper": whisper})
        base_url, _ = self.start(app)
        body = {
            "audioPath": str(self.audio),
            "language": "vi",
            "prompt": "",
            "vocabularyHint": "",
        }
        status, health, _ = http_json(base_url + "/health")
        self.assertEqual(status, 200)
        self.assertNotIn("top-secret-token", json.dumps(health))

        status, data, _ = http_json(base_url + "/transcribe", method="POST", body=body)
        self.assertEqual(status, 401)
        self.assertEqual(data, {"error": "Unauthorized"})

        for bad_headers in (
            {"x-stt-token": "wrong"},
            {"Authorization": "Bearer wrong"},
            {"Authorization": "Basic top-secret-token"},
        ):
            status, data, _ = http_json(
                base_url + "/transcribe", method="POST", body=body, headers=bad_headers
            )
            self.assertEqual(status, 401, msg=str(bad_headers))

        status, data, _ = http_json(
            base_url + "/transcribe",
            method="POST",
            body=body,
            headers={"x-stt-token": "top-secret-token"},
        )
        self.assertEqual(status, 200)
        status, data, _ = http_json(
            base_url + "/transcribe",
            method="POST",
            body=body,
            headers={"Authorization": "Bearer top-secret-token"},
        )
        self.assertEqual(status, 200)

        status, _, _ = http_json(base_url + "/unload", method="POST")
        self.assertEqual(status, 401)
        status, data, _ = http_json(
            base_url + "/unload",
            method="POST",
            headers={"x-stt-token": "top-secret-token"},
        )
        self.assertEqual(status, 200)
        self.assertIs(data["ok"], True)

    def test_fallback_whisper_failure_uses_zipformer(self) -> None:
        whisper = FakeProvider(
            "local_whisper",
            error=ProviderError("local_whisper", "simulated CUDA failure"),
            health=whisper_health(),
        )
        zipformer = FakeProvider(
            "local_zipformer",
            result={
                "text": "zipformer text",
                "segments": [
                    {
                        "start": 0.1,
                        "end": 0.9,
                        "text": "zipformer text",
                        "speaker": "Speaker 1",
                    }
                ],
                "language": "vi",
                "provider": "local_zipformer",
                "model": model_manager.DEFAULT_ZIPFORMER_MODEL,
                "device": "cpu",
            },
            health=zipformer_health(),
        )
        app = self.make_app(
            providers={"local_whisper": whisper, "local_zipformer": zipformer}
        )
        base_url, _ = self.start(app)
        status, data, _ = http_json(
            base_url + "/transcribe",
            method="POST",
            body={"audioPath": str(self.audio), "language": "vi"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["provider"], "local_zipformer")
        self.assertEqual(data["text"], "zipformer text")
        self.assertEqual(data["device"], "cpu")
        self.assertEqual(len([c for c in whisper.calls if c[0] == "transcribe"]), 1)
        self.assertEqual(len([c for c in zipformer.calls if c[0] == "transcribe"]), 1)

    def test_all_providers_unavailable_returns_503(self) -> None:
        whisper = FakeProvider("local_whisper", available=False)
        zipformer = FakeProvider("local_zipformer", available=False)
        app = self.make_app(
            providers={"local_whisper": whisper, "local_zipformer": zipformer}
        )
        base_url, _ = self.start(app)
        status, data, _ = http_json(
            base_url + "/transcribe",
            method="POST",
            body={"audioPath": str(self.audio)},
        )
        self.assertEqual(status, 503)
        self.assertIn("error", data)
        self.assertEqual([c for c in whisper.calls if c[0] == "transcribe"], [])
        self.assertEqual([c for c in zipformer.calls if c[0] == "transcribe"], [])

    def test_all_providers_fail_returns_500(self) -> None:
        whisper = FakeProvider(
            "local_whisper", error=ProviderError("local_whisper", "boom-whisper")
        )
        zipformer = FakeProvider(
            "local_zipformer", error=ProviderError("local_zipformer", "boom-zipformer")
        )
        app = self.make_app(
            providers={"local_whisper": whisper, "local_zipformer": zipformer}
        )
        base_url, _ = self.start(app)
        status, data, _ = http_json(
            base_url + "/transcribe",
            method="POST",
            body={"audioPath": str(self.audio)},
        )
        self.assertEqual(status, 500)
        self.assertIn("boom", data["error"])

    def test_explicit_provider_does_not_fall_back(self) -> None:
        whisper = FakeProvider("local_whisper", health=whisper_health())
        zipformer = FakeProvider("local_zipformer", health=zipformer_health())
        app = self.make_app(
            providers={"local_whisper": whisper, "local_zipformer": zipformer}
        )
        base_url, _ = self.start(app)
        status, data, _ = http_json(
            base_url + "/transcribe",
            method="POST",
            body={
                "audioPath": str(self.audio),
                "provider": "local_zipformer",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["provider"], "local_zipformer")
        self.assertEqual([c for c in whisper.calls if c[0] == "transcribe"], [])
        self.assertEqual(len([c for c in zipformer.calls if c[0] == "transcribe"]), 1)

    def test_warmup_and_unload(self) -> None:
        whisper = FakeProvider("local_whisper", health=whisper_health())
        zipformer = FakeProvider("local_zipformer", health=zipformer_health())
        app = self.make_app(
            providers={"local_whisper": whisper, "local_zipformer": zipformer}
        )
        base_url, _ = self.start(app)
        status, data, _ = http_json(base_url + "/warmup", method="POST")
        self.assertEqual(status, 200)
        self.assertIs(data["ok"], True)
        self.assertEqual(data["provider"], "local_whisper")
        self.assertIsInstance(data["elapsedMs"], int)
        self.assertEqual(len(whisper.warmup_calls), 1)

        status, data, _ = http_json(
            base_url + "/warmup",
            method="POST",
            body={"provider": "local_zipformer", "model": "base"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["provider"], "local_zipformer")
        self.assertEqual(zipformer.warmup_calls[-1]["model"], "base")

        status, data, _ = http_json(base_url + "/unload", method="POST")
        self.assertEqual(status, 200)
        self.assertEqual(
            data,
            {
                "ok": True,
                "unloaded": ["local_whisper", "local_zipformer"],
                "loaded_models": [],
            },
        )
        self.assertEqual(whisper.unloaded, 1)
        self.assertEqual(zipformer.unloaded, 1)

        status, data, _ = http_json(
            base_url + "/warmup",
            method="POST",
            body={"provider": "local_whisper", "device": "bad"},
        )
        self.assertEqual(status, 400)

    def test_warmup_unavailable_returns_503(self) -> None:
        app = self.make_app(
            providers={"local_whisper": FakeProvider("local_whisper", available=False)}
        )
        base_url, _ = self.start(app)
        status, data, _ = http_json(base_url + "/warmup", method="POST")
        self.assertEqual(status, 503)
        self.assertIn("error", data)


class ConfigAndModelManagerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_config_from_env_validation(self) -> None:
        cfg = WorkerConfig.from_env(
            {
                "STT_WORKER_PORT": "18765",
                "STT_WORKER_TOKEN": "tkn",
                "LOCAL_WHISPER_MODEL": "base",
                "STT_WORKER_PROVIDER_ORDER": "local_zipformer,local_whisper",
                "STT_WORKER_HOST": "localhost",
                "STT_WORKER_ALLOW_DOWNLOAD": "1",
                "LOCAL_WHISPER_DEVICE": "CPU",
            }
        )
        self.assertEqual(cfg.host, "localhost")
        self.assertEqual(cfg.port, 18765)
        self.assertEqual(cfg.token, "tkn")
        self.assertEqual(cfg.whisper_model, "base")
        self.assertEqual(cfg.provider_order, ("local_zipformer", "local_whisper"))
        self.assertTrue(cfg.allow_download)
        self.assertEqual(cfg.whisper_device, "cpu")

        defaults = WorkerConfig.from_env({})
        self.assertEqual(defaults.host, "127.0.0.1")
        self.assertEqual(defaults.port, 8765)
        self.assertEqual(defaults.provider_order, ("local_whisper", "local_zipformer"))
        self.assertEqual(defaults.whisper_compute_type, "auto")

        for bad in (
            {"STT_WORKER_HOST": "0.0.0.0"},
            {"STT_WORKER_PORT": "99999"},
            {"STT_WORKER_PORT": "0"},
            {"STT_WORKER_PROVIDER_ORDER": "groq"},
            {"LOCAL_WHISPER_DEVICE": "tpu"},
            {"LOCAL_WHISPER_COMPUTE_TYPE": "magic"},
        ):
            with self.subTest(env=bad), self.assertRaises(ValueError):
                WorkerConfig.from_env(bad)

    def test_model_manager_paths(self) -> None:
        data_dir = self.root / "data"
        self.assertEqual(
            model_manager.default_models_dir({"LAXIS_DATA_DIR": str(data_dir)}),
            (data_dir / "models").resolve(),
        )
        override = self.root / "custom"
        self.assertEqual(
            model_manager.default_models_dir(
                {
                    "LAXIS_DATA_DIR": str(data_dir),
                    "STT_WORKER_MODELS_DIR": str(override),
                }
            ),
            override.resolve(),
        )
        fallback = model_manager.default_models_dir({})
        self.assertTrue(
            str(fallback).endswith("models"),
            msg=f"unexpected fallback {fallback}",
        )

        explicit_dir = self.root / "zipformer-explicit"
        self.assertEqual(
            model_manager.zipformer_model_dir(
                model_manager.DEFAULT_ZIPFORMER_MODEL, explicit_dir
            ),
            explicit_dir.resolve(),
        )
        env_dir = self.root / "zipformer-env"
        self.assertEqual(
            model_manager.zipformer_model_dir(
                model_manager.DEFAULT_ZIPFORMER_MODEL,
                None,
                env={"LOCAL_ZIPFORMER_MODEL_DIR": str(env_dir)},
            ),
            env_dir.resolve(),
        )

    def test_whisper_cache_detection_and_resolution(self) -> None:
        models_dir = self.root / "models"
        model_dir = models_dir / "faster-whisper-unitmodel"
        model_dir.mkdir(parents=True)
        for name in ("model.bin", "config.json", "tokenizer.json"):
            (model_dir / name).write_bytes(b"x")
        env = {
            "LAXIS_DATA_DIR": str(self.root / "laxis-data"),
            "HF_HOME": str(self.root / "hf-home"),
        }
        model = "unitmodel"

        self.assertTrue(model_manager.whisper_model_cached(model, models_dir, env=env))
        resolved = model_manager.resolve_whisper_load(
            model, models_dir, allow_download=False, env=env
        )
        self.assertEqual(resolved["model"], str(model_dir))
        self.assertTrue(resolved["cached"])
        self.assertTrue(resolved["local_files_only"])

        missing = "unitmodel-missing"
        self.assertFalse(
            model_manager.whisper_model_cached(missing, models_dir, env=env)
        )
        resolved_missing = model_manager.resolve_whisper_load(
            missing, models_dir, allow_download=False, env=env
        )
        self.assertEqual(resolved_missing["model"], missing)
        self.assertFalse(resolved_missing["cached"])
        self.assertTrue(resolved_missing["local_files_only"])
        self.assertEqual(resolved_missing["download_root"], str(models_dir))

        resolved_download = model_manager.resolve_whisper_load(
            missing, models_dir, allow_download=True, env=env
        )
        self.assertFalse(resolved_download["local_files_only"])

        (model_dir / "model.bin").unlink()
        self.assertFalse(model_manager.whisper_model_cached(model, models_dir, env=env))

    def test_hf_cache_dir_resolution(self) -> None:
        self.assertEqual(
            model_manager.hf_cache_dir({"HF_HOME": str(self.root / "hf")}),
            self.root / "hf" / "hub",
        )
        self.assertEqual(
            model_manager.hf_cache_dir({"HF_HOME": str(self.root / "hub")}),
            self.root / "hub",
        )
        self.assertEqual(
            model_manager.hf_cache_dir(
                {"HUGGINGFACE_HUB_CACHE": str(self.root / "hfcache")}
            ),
            self.root / "hfcache" / "hub",
        )

    def test_zipformer_checksum_report(self) -> None:
        model_dir = self.root / "zipformer"
        model_dir.mkdir()
        (model_dir / "tokens.txt").write_text("abc", encoding="utf-8")
        report = model_manager.zipformer_checksum_report(model_dir)
        self.assertFalse(report["encoder.int8.onnx"]["exists"])
        self.assertFalse(report["encoder.int8.onnx"]["ok"])
        self.assertTrue(report["tokens.txt"]["exists"])
        self.assertFalse(report["tokens.txt"]["ok"])  # pinned hash does not match
        self.assertEqual(
            set(model_manager.zipformer_missing_files(model_dir)),
            {"encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx"},
        )


class ProviderLogicTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.audio = self.root / "sample.wav"
        self.audio.write_bytes(b"RIFFfake")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_zipformer_provider_missing_model(self) -> None:
        missing_dir = self.root / "missing-zipformer"
        config = WorkerConfig(zipformer_model_dir=missing_dir)
        provider = ZipformerProvider(config)
        self.assertFalse(provider.is_available())
        health = provider.health()
        self.assertIs(health["model_cached"], False)
        self.assertEqual(
            set(health["missing_files"]),
            set(model_manager.ZIPFORMER_FILES),
        )
        with self.assertRaises(ProviderUnavailable):
            provider.transcribe(str(self.audio))
        with self.assertRaises(ProviderUnavailable):
            provider.warmup()

    def test_faster_whisper_device_resolution(self) -> None:
        class ProbeProvider(FasterWhisperProvider):
            def __init__(self, config: WorkerConfig, cuda: int) -> None:
                super().__init__(config)
                self.cuda = cuda

            def _cuda_count(self) -> int:
                return self.cuda

        auto_cpu = ProbeProvider(WorkerConfig(whisper_device="auto"), 0)
        self.assertEqual(auto_cpu._resolve_device(), ("cpu", "int8"))
        auto_gpu = ProbeProvider(WorkerConfig(whisper_device="auto"), 1)
        self.assertEqual(auto_gpu._resolve_device(), ("cuda", "int8_float16"))
        explicit_cpu = ProbeProvider(
            WorkerConfig(whisper_device="auto", whisper_compute_type="auto"), 1
        )
        self.assertEqual(explicit_cpu._resolve_device("cpu", None), ("cpu", "int8"))
        self.assertEqual(
            explicit_cpu._resolve_device("cuda", "float16"),
            ("cuda", "float16"),
        )
        self.assertEqual(
            explicit_cpu._resolve_device("auto", "int8_float32"),
            ("cuda", "int8_float32"),
        )

    def test_faster_whisper_health_fields(self) -> None:
        class ProbeProvider(FasterWhisperProvider):
            def is_available(self) -> bool:
                return True

            def _cuda_count(self) -> int:
                return 1

        config = WorkerConfig(
            whisper_model="base",
            whisper_model_dir=self.root / "models",
        )
        health = ProbeProvider(config).health()
        for key in (
            "installed",
            "model",
            "model_cached",
            "effective_model",
            "device",
            "compute_type",
            "cuda_device_count",
            "loaded",
            "loaded_models",
        ):
            self.assertIn(key, health)
        self.assertEqual(health["model"], "base")
        self.assertEqual(health["device"], "cuda")
        self.assertEqual(health["compute_type"], "int8_float16")
        self.assertEqual(health["cuda_device_count"], 1)
        self.assertIs(health["loaded"], False)

    def test_faster_whisper_cuda_load_failure_falls_back_to_cpu(self) -> None:
        class FakeModel:
            def __init__(self, device: str) -> None:
                self.device = device
                self.kwargs: dict | None = None

            def transcribe(self, path: str, **kwargs: object):
                self.kwargs = kwargs
                seg = SimpleNamespace(text=" xin chào ", start=0.0, end=1.2)
                info = SimpleNamespace(language="vi")
                return iter([seg]), info

        class FallbackProvider(FasterWhisperProvider):
            def __init__(self, config: WorkerConfig) -> None:
                super().__init__(config)
                self.attempts: list[tuple[str, str, str]] = []
                self.models: list[FakeModel] = []
                self.cleared = 0

            def is_available(self) -> bool:
                return True

            def _cuda_count(self) -> int:
                return 1

            def _load_model(self, model_name: str, device: str, compute: str):
                self.attempts.append((model_name, device, compute))
                if device == "cuda":
                    raise RuntimeError("CUDA out of memory")
                model = FakeModel(device)
                self.models.append(model)
                return model

            def _clear_models(self) -> None:
                super()._clear_models()
                self.cleared += 1

        config = WorkerConfig(
            whisper_model="base",
            whisper_model_dir=self.root / "models",
            whisper_beam_size=5,
            whisper_vad_filter=True,
        )
        provider = FallbackProvider(config)
        result = provider.transcribe(
            str(self.audio),
            language="vi",
            prompt="meeting prompt",
            device="cuda",
            compute_type="int8_float16",
        )
        self.assertEqual(result["device"], "cpu")
        self.assertEqual(result["compute_type"], "int8")
        self.assertEqual(result["provider"], "local_whisper")
        self.assertEqual(result["model"], "base")
        self.assertEqual(result["text"], "xin chào")
        self.assertEqual(result["segments"][0]["speaker"], "Speaker 1")
        self.assertEqual(
            provider.attempts,
            [
                ("base", "cuda", "int8_float16"),
                ("base", "cpu", "int8"),
            ],
        )
        self.assertGreaterEqual(provider.cleared, 1)
        self.assertEqual(len(provider.models), 1)
        model = provider.models[0]
        self.assertEqual(model.device, "cpu")
        assert model.kwargs is not None
        self.assertEqual(model.kwargs["language"], "vi")
        self.assertEqual(model.kwargs["beam_size"], 5)
        self.assertIs(model.kwargs["vad_filter"], True)
        self.assertEqual(model.kwargs["initial_prompt"], "meeting prompt")
        self.assertIs(model.kwargs["condition_on_previous_text"], False)
        # Auto language passes None so Whisper detects it.
        self.assertEqual(provider.loaded_models()[0]["device"], "cpu")
        provider.unload()
        self.assertEqual(provider.loaded_models(), [])

    def test_faster_whisper_cuda_transcribe_error_falls_back_to_cpu(self) -> None:
        class FakeModel:
            def __init__(self, device: str) -> None:
                self.device = device

            def transcribe(self, path: str, **kwargs: object):
                if self.device == "cuda":
                    raise RuntimeError("CUDA failed with error out of memory")
                seg = SimpleNamespace(text="ok", start=0.0, end=0.5)
                return iter([seg]), SimpleNamespace(language="vi")

        class FallbackProvider(FasterWhisperProvider):
            def __init__(self, config: WorkerConfig) -> None:
                super().__init__(config)
                self.attempts: list[tuple[str, str]] = []

            def is_available(self) -> bool:
                return True

            def _cuda_count(self) -> int:
                return 1

            def _load_model(self, model_name: str, device: str, compute: str):
                self.attempts.append((device, compute))
                return FakeModel(device)

            def _clear_models(self) -> None:
                super()._clear_models()

        provider = FallbackProvider(
            WorkerConfig(whisper_model="base", whisper_model_dir=self.root / "m")
        )
        result = provider.transcribe(str(self.audio), language="vi")
        self.assertEqual(result["device"], "cpu")
        self.assertEqual(result["text"], "ok")
        self.assertEqual(provider.attempts, [("cuda", "int8_float16"), ("cpu", "int8")])

    def test_faster_whisper_cuda_failure_disables_cuda_for_subsequent_requests(self) -> None:
        class FakeModel:
            def __init__(self, device: str) -> None:
                self.device = device

            def transcribe(self, path: str, **kwargs: object):
                if self.device == "cuda":
                    raise RuntimeError("Library cublas64_12.dll is not found or cannot be loaded")
                seg = SimpleNamespace(text="ok", start=0.0, end=0.5)
                return iter([seg]), SimpleNamespace(language="vi")

        class StickyFallbackProvider(FasterWhisperProvider):
            def __init__(self, config: WorkerConfig) -> None:
                super().__init__(config)
                self.attempts: list[tuple[str, str]] = []

            def is_available(self) -> bool:
                return True

            def _cuda_count(self) -> int:
                return 1

            def _load_model(self, model_name: str, device: str, compute: str):
                self.attempts.append((device, compute))
                return FakeModel(device)

        provider = StickyFallbackProvider(
            WorkerConfig(whisper_model="base", whisper_model_dir=self.root / "m")
        )
        first = provider.transcribe(str(self.audio), language="vi")
        second = provider.transcribe(str(self.audio), language="vi")
        third = provider.transcribe(
            str(self.audio), language="vi", device="cuda", compute_type="int8_float16"
        )
        self.assertEqual(first["device"], "cpu")
        self.assertEqual(second["device"], "cpu")
        self.assertEqual(third["device"], "cpu")
        self.assertEqual(third["compute_type"], "int8")
        self.assertEqual(
            provider.attempts,
            [("cuda", "int8_float16"), ("cpu", "int8")],
        )
        self.assertEqual(provider.health()["device"], "cpu")

    def test_faster_whisper_all_attempts_fail_raises(self) -> None:
        class FailingProvider(FasterWhisperProvider):
            def is_available(self) -> bool:
                return True

            def _cuda_count(self) -> int:
                return 1

            def _load_model(self, model_name: str, device: str, compute: str):
                raise RuntimeError(f"cannot load on {device}")

        provider = FailingProvider(
            WorkerConfig(
                whisper_model="base",
                whisper_model_dir=self.root / "missing",
                whisper_device="cuda",
            )
        )
        with self.assertRaises(ProviderError) as ctx:
            provider.transcribe(str(self.audio))
        self.assertIn("cpu", str(ctx.exception))
        with self.assertRaises(ProviderError):
            provider.warmup()

    def test_faster_whisper_not_installed_raises_unavailable(self) -> None:
        class NotInstalled(FasterWhisperProvider):
            def is_available(self) -> bool:
                return False

        provider = NotInstalled(WorkerConfig())
        with self.assertRaises(ProviderUnavailable):
            provider.transcribe(str(self.audio))
        health = provider.health()
        self.assertIs(health["installed"], False)
        self.assertIsNone(health["device"])


class DownloadResumeTests(unittest.TestCase):
    PAYLOAD = b"0123456789abcdef" * 2048  # 32 KB

    def _start_file_server(self, support_range: bool):
        requests: list[str | None] = []
        payload = self.PAYLOAD

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                range_header = self.headers.get("Range")
                requests.append(range_header)
                if range_header and support_range:
                    start = int(range_header.split("=")[1].split("-")[0])
                    body = payload[start:]
                    self.send_response(206)
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header(
                        "Content-Range",
                        f"bytes {start}-{len(payload) - 1}/{len(payload)}",
                    )
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)

            def log_message(self, *args: object) -> None:
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
        )
        thread.start()
        url = f"http://127.0.0.1:{server.server_address[1]}/model.bin"
        return server, thread, url, requests

    def test_resume_uses_range_and_verifies_checksum(self) -> None:
        import hashlib

        server, thread, url, requests = self._start_file_server(True)
        self.addCleanup(self._cleanup, server, thread)
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "model.bin"
            part = dest.with_name(dest.name + ".part")
            part.write_bytes(self.PAYLOAD[:100])
            expected = hashlib.sha256(self.PAYLOAD).hexdigest()
            download_models.download_file_resume(url, dest, expected)
            self.assertEqual(dest.read_bytes(), self.PAYLOAD)
            self.assertFalse(part.exists())
            self.assertEqual(requests, ["bytes=100-"])

    def test_resume_restarts_when_server_ignores_range(self) -> None:
        server, thread, url, requests = self._start_file_server(False)
        self.addCleanup(self._cleanup, server, thread)
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "model.bin"
            part = dest.with_name(dest.name + ".part")
            part.write_bytes(b"stale-partial-data")
            download_models.download_file_resume(url, dest)
            self.assertEqual(dest.read_bytes(), self.PAYLOAD)
            self.assertEqual(requests, [f"bytes={len(b'stale-partial-data')}-"])

    def test_checksum_mismatch_keeps_partial_file(self) -> None:
        server, thread, url, _requests = self._start_file_server(True)
        self.addCleanup(self._cleanup, server, thread)
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "model.bin"
            with self.assertRaises(RuntimeError):
                download_models.download_file_resume(url, dest, "0" * 64)
            self.assertFalse(dest.exists())
            self.assertTrue(dest.with_name(dest.name + ".part").exists())

    @staticmethod
    def _cleanup(server: ThreadingHTTPServer, thread: threading.Thread) -> None:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


class RealZipformerIntegrationTests(WorkerServerTestCase):
    def test_real_zipformer_health_transcribe_and_unload(self) -> None:
        model_dir = model_manager.zipformer_model_dir(
            model_manager.DEFAULT_ZIPFORMER_MODEL, None
        )
        wav = model_dir / "test_wavs" / "0.wav"
        if not model_manager.zipformer_cached(model_dir) or not wav.is_file():
            self.skipTest("Zipformer model/test wav not present on this machine")
        config = WorkerConfig(
            host="127.0.0.1",
            port=0,
            provider_order=("local_zipformer",),
            zipformer_model=model_manager.DEFAULT_ZIPFORMER_MODEL,
            zipformer_model_dir=model_dir,
        )
        app = self.make_app(providers=None, environment=None, config=config)
        # Use real providers for this test.
        app.providers = worker.build_providers(config)
        base_url, _ = self.start(app)

        status, health, _ = http_json(base_url + "/health")
        self.assertEqual(status, 200)
        self.assertEqual(health["status"], "ok")
        self.assertIs(health["local_zipformer"]["model_cached"], True)
        self.assertIs(health["local_zipformer"]["installed"], True)
        self.assertIs(health["local_zipformer"]["loaded"], False)

        status, data, _ = http_json(
            base_url + "/transcribe",
            method="POST",
            body={
                "audioPath": str(wav),
                "language": "vi",
                "prompt": "",
                "vocabularyHint": "",
            },
            timeout=120,
        )
        self.assertEqual(status, 200, msg=str(data))
        self.assertEqual(data["provider"], "local_zipformer")
        self.assertEqual(data["device"], "cpu")
        self.assertEqual(data["model"], model_manager.DEFAULT_ZIPFORMER_MODEL)
        self.assertTrue(data["text"].strip())
        self.assertGreaterEqual(len(data["segments"]), 1)
        segment = data["segments"][0]
        for key in ("start", "end", "text", "speaker"):
            self.assertIn(key, segment)
        self.assertIsInstance(data["elapsedMs"], int)
        self.assertGreater(data["elapsedMs"], 0)

        status, health_after, _ = http_json(base_url + "/health")
        self.assertEqual(status, 200)
        self.assertIs(health_after["local_zipformer"]["loaded"], True)
        self.assertIn("local_zipformer", health_after["loaded_models"])

        status, unloaded, _ = http_json(base_url + "/unload", method="POST")
        self.assertEqual(status, 200)
        self.assertIn("local_zipformer", unloaded["unloaded"])
        status, health_final, _ = http_json(base_url + "/health")
        self.assertEqual(status, 200)
        self.assertIs(health_final["local_zipformer"]["loaded"], False)


if __name__ == "__main__":
    unittest.main()
