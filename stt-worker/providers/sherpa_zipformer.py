"""sherpa-onnx Zipformer-vi-30M int8 CPU provider (offline, non-Whisper).

Ported from ``backend/stt_providers.py`` (Phase 3) for the standalone worker.
Long audio is split into ~28s chunks with timestamp offsets added.
"""

from __future__ import annotations

import logging
import threading
from typing import Any

import model_manager

from .base import ProviderUnavailable

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16000


class ZipformerProvider:
    name = "local_zipformer"

    def __init__(self, config: Any) -> None:
        self.config = config
        self.model_name = config.zipformer_model
        self.model_dir = model_manager.zipformer_model_dir(
            self.model_name, config.zipformer_model_dir
        )
        self.num_threads = config.zipformer_num_threads
        self.chunk_seconds = config.zipformer_chunk_seconds
        self.sample_rate = SAMPLE_RATE
        self._recognizers: dict[tuple[str, int], Any] = {}
        self._lock = threading.Lock()
        self._installed: bool | None = None

    def _sherpa_installed(self) -> bool:
        if self._installed is None:
            try:
                import sherpa_onnx  # noqa: F401

                self._installed = True
            except Exception:  # noqa: BLE001 - import failure means unavailable
                self._installed = False
        return self._installed

    def is_available(self) -> bool:
        return self._sherpa_installed() and model_manager.zipformer_cached(
            self.model_dir
        )

    def health(self) -> dict[str, Any]:
        with self._lock:
            loaded = bool(self._recognizers)
        missing = model_manager.zipformer_missing_files(self.model_dir)
        return {
            "installed": self._sherpa_installed(),
            "model": self.model_name,
            "model_cached": not missing,
            "model_dir": str(self.model_dir),
            "missing_files": missing,
            "num_threads": self.num_threads,
            "chunk_seconds": self.chunk_seconds,
            "loaded": loaded,
        }

    def _get_recognizer(self):
        if not self._sherpa_installed():
            raise ProviderUnavailable(
                self.name, "sherpa-onnx is not installed (pip install sherpa-onnx)"
            )
        key = (str(self.model_dir), self.num_threads)
        with self._lock:
            recognizer = self._recognizers.get(key)
            if recognizer is not None:
                return recognizer
            missing = model_manager.zipformer_missing_files(self.model_dir)
            if missing:
                raise ProviderUnavailable(
                    self.name,
                    f"Zipformer model is not downloaded at {self.model_dir} "
                    f"(missing: {', '.join(missing)}). Run: "
                    "python stt-worker/download_models.py --provider zipformer",
                )
            import sherpa_onnx

            recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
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
            self._recognizers[key] = recognizer
            return recognizer

    def _transcribe_sync(self, path: str) -> dict[str, Any]:
        if not self._sherpa_installed():
            raise ProviderUnavailable(
                self.name, "sherpa-onnx is not installed (pip install sherpa-onnx)"
            )
        missing = model_manager.zipformer_missing_files(self.model_dir)
        if missing:
            raise ProviderUnavailable(
                self.name,
                f"Zipformer model is not downloaded at {self.model_dir} "
                f"(missing: {', '.join(missing)}). Run: "
                "python stt-worker/download_models.py --provider zipformer",
            )
        import numpy as np
        import soundfile as sf

        samples, sample_rate = sf.read(path, dtype="float32", always_2d=False)
        if getattr(samples, "ndim", 1) > 1:
            samples = samples.mean(axis=1)
        if sample_rate != self.sample_rate:
            duration = len(samples) / float(sample_rate)
            target_len = max(1, round(duration * self.sample_rate))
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
                seg_start = offset
                seg_end = offset
                first_ts = True
                for idx, _tok in enumerate(tokens):
                    ts = float(timestamps[idx]) if idx < len(timestamps) else None
                    if ts is not None and ts >= 0:
                        if first_ts:
                            seg_start = offset + ts
                            first_ts = False
                        seg_end = offset + ts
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
        # Zipformer is a Vietnamese-only CPU model; prompt/device/model overrides do not apply.
        return self._transcribe_sync(path)

    def warmup(
        self,
        *,
        model: str | None = None,
        device: str | None = None,
        compute_type: str | None = None,
    ) -> dict[str, Any]:
        self._get_recognizer()
        return {
            "provider": self.name,
            "model": self.model_name,
            "device": "cpu",
            "compute_type": "int8",
        }

    def unload(self) -> None:
        with self._lock:
            self._recognizers.clear()

    def _loaded(self) -> bool:
        with self._lock:
            return bool(self._recognizers)
