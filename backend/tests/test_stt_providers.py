import asyncio
import json
from pathlib import Path

import pytest

import stt_providers
import stt_service
from stt_providers import (
    STTProviderError,
    TranscriptionUnavailable,
    get_stt_health,
    transcribe_chunk_with_fallback,
)


class FakeProvider:
    calls: list[str] = []

    def __init__(self, behavior: str, name: str):
        self.behavior = behavior
        self.name = name

    def is_available(self) -> bool:
        return self.behavior != "unavailable"

    async def transcribe_chunk(self, path, **_kwargs):
        FakeProvider.calls.append(self.name)
        if self.behavior == "raise":
            raise STTProviderError(self.name, "simulated failure")
        if self.behavior == "empty":
            return {
                "text": "",
                "segments": [],
                "language": "vi",
                "provider": self.name,
                "device": "cpu",
            }
        return {
            "text": f"text from {self.name}",
            "segments": [
                {
                    "start": 0.0,
                    "end": 1.0,
                    "text": f"text from {self.name}",
                    "speaker": "Speaker 1",
                }
            ],
            "language": "vi",
            "provider": self.name,
            "device": "cpu",
        }


def install_fakes(monkeypatch, mapping):
    FakeProvider.calls = []
    for provider_name, (behavior, label) in mapping.items():
        monkeypatch.setitem(
            stt_providers.PROVIDER_CLASSES,
            provider_name,
            (lambda behavior=behavior, label=label: FakeProvider(behavior, label)),
        )


def test_provider_chain_falls_back_after_failure(monkeypatch):
    monkeypatch.setenv("STT_PROVIDER_ORDER", "groq,local_whisper,local_zipformer")
    install_fakes(
        monkeypatch,
        {
            "groq": ("raise", "groq"),
            "local_whisper": ("ok", "local_whisper"),
            "local_zipformer": ("ok", "local_zipformer"),
        },
    )
    result = asyncio.run(
        transcribe_chunk_with_fallback("chunk.mp3", language="vi", prompt="p")
    )
    assert result["provider"] == "local_whisper"
    assert FakeProvider.calls == ["groq", "local_whisper"]


def test_provider_chain_falls_back_on_empty_and_unavailable(monkeypatch):
    monkeypatch.setenv("STT_PROVIDER_ORDER", "groq,local_whisper,local_zipformer")
    FakeProvider.calls = []
    monkeypatch.setitem(
        stt_providers.PROVIDER_CLASSES,
        "groq",
        lambda: FakeProvider("unavailable", "groq"),
    )
    monkeypatch.setitem(
        stt_providers.PROVIDER_CLASSES,
        "local_whisper",
        lambda: FakeProvider("empty", "local_whisper"),
    )
    monkeypatch.setitem(
        stt_providers.PROVIDER_CLASSES,
        "local_zipformer",
        lambda: FakeProvider("ok", "local_zipformer"),
    )
    result = asyncio.run(
        transcribe_chunk_with_fallback("chunk.mp3", language="vi", prompt="p")
    )
    assert result["provider"] == "local_zipformer"
    assert FakeProvider.calls == ["local_whisper", "local_zipformer"]


def test_provider_chain_raises_when_all_fail(monkeypatch):
    monkeypatch.setenv("STT_PROVIDER_ORDER", "groq,local_whisper")
    install_fakes(
        monkeypatch,
        {"groq": ("raise", "groq"), "local_whisper": ("unavailable", "local_whisper")},
    )
    with pytest.raises(TranscriptionUnavailable):
        asyncio.run(
            transcribe_chunk_with_fallback("chunk.mp3", language="vi", prompt="p")
        )


def test_provider_chain_returns_empty_when_all_return_empty(monkeypatch):
    monkeypatch.setenv("STT_PROVIDER_ORDER", "groq,local_whisper")
    install_fakes(
        monkeypatch,
        {"groq": ("empty", "groq"), "local_whisper": ("empty", "local_whisper")},
    )
    result = asyncio.run(
        transcribe_chunk_with_fallback("chunk.mp3", language="vi", prompt="p")
    )
    assert result["text"] == ""
    assert FakeProvider.calls == ["groq", "local_whisper"]


def test_stt_health_shape_without_secrets(monkeypatch, tmp_path):
    monkeypatch.setenv("STT_PROVIDER_ORDER", "groq,local_whisper,local_zipformer")
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setenv("LOCAL_ZIPFORMER_MODEL_DIR", str(tmp_path / "missing-zipformer"))
    health = get_stt_health()
    assert health["order"] == ["groq", "local_whisper", "local_zipformer"]
    assert health["groq_configured"] is False
    assert "gpu" in health
    assert health["local_whisper"]["model"] == "small"
    assert health["local_zipformer"]["model_cached"] is False
    rendered = json.dumps(health)
    assert "GROQ_API_KEY" not in rendered


def test_transcribe_audio_file_uses_provider_chain_and_checkpoint(
    monkeypatch, tmp_path
):
    source = tmp_path / "meeting.webm"
    source.write_bytes(b"fake-audio-source")
    chunk0 = tmp_path / "chunk0.mp3"
    chunk1 = tmp_path / "chunk1.mp3"
    chunk0.write_bytes(b"c0")
    chunk1.write_bytes(b"c1")
    monkeypatch.setattr(
        stt_service,
        "process_audio_for_transcription",
        lambda path, work_dir: [
            {"path": chunk0, "offset": 0.0, "duration": 10.0},
            {"path": chunk1, "offset": 10.0, "duration": 10.0},
        ],
    )
    calls: list[str] = []
    fail_chunk1 = {"active": True}

    async def fake_chain(path, **_kwargs):
        calls.append(str(path))
        if str(path) == str(chunk0):
            if calls.count(str(chunk0)) > 1:
                raise AssertionError(
                    "chunk 0 should be served from checkpoint on retry"
                )
            return {
                "text": "hello",
                "segments": [
                    {"start": 0.0, "end": 2.0, "text": "hello", "speaker": "Speaker 1"}
                ],
                "language": "vi",
                "provider": "groq",
                "device": "cloud",
            }
        if fail_chunk1["active"]:
            fail_chunk1["active"] = False
            raise TranscriptionUnavailable("all providers failed for chunk 1")
        return {
            "text": "world",
            "segments": [
                {"start": 0.5, "end": 1.5, "text": "world", "speaker": "Speaker 1"}
            ],
            "language": "vi",
            "provider": "local_whisper",
            "device": "cuda",
        }

    monkeypatch.setattr(stt_service, "transcribe_chunk_with_fallback", fake_chain)
    with pytest.raises(RuntimeError, match="STT unavailable"):
        asyncio.run(stt_service.transcribe_audio_file(str(source), "vi"))
    progress = Path(str(source) + ".stt_progress.json")
    assert progress.is_file()
    assert "0" in json.loads(progress.read_text(encoding="utf-8"))["chunks"]

    result = asyncio.run(stt_service.transcribe_audio_file(str(source), "vi"))
    assert result["text"] == "hello world"
    assert [seg["start"] for seg in result["segments"]] == [0.0, 10.5]
    assert result["provider_used"] == "groq,local_whisper"
    assert result["device_used"] == "cloud,cuda"
    assert not progress.exists()
    assert calls.count(str(chunk0)) == 1
    assert calls.count(str(chunk1)) == 2
