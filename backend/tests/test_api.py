import asyncio
import json
import subprocess
import time
from pathlib import Path

from fastapi.testclient import TestClient

import main
from database import SessionLocal, Transcription


def fake_insights(*_args, **_kwargs):
    async def result():
        return {
            "title": "Test meeting",
            "summary": "Summary",
            "key_points": ["Point"],
            "decisions": [],
            "action_items": [],
            "topics": [],
            "sentiment": "neutral",
            "next_meeting_agenda": [],
            "meeting_minute": {"discussion_notes": []},
        }

    return result()


def make_wav(tmp_path: Path) -> bytes:
    audio = tmp_path / "tone.wav"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=1000:duration=1",
            "-c:a",
            "pcm_s16le",
            str(audio),
        ],
        capture_output=True,
        check=True,
    )
    return audio.read_bytes()


def patch_providers(monkeypatch):
    async def fake_transcribe(*_args, **_kwargs):
        return {
            "text": "Xin chào cuộc họp",
            "segments": [{"start": 0, "end": 1, "text": "Xin chào cuộc họp"}],
            "language": "vi",
        }

    async def fake_diarize(segments, *_args, **_kwargs):
        return segments

    monkeypatch.setattr(main, "transcribe_audio_file", fake_transcribe)
    monkeypatch.setattr(main, "diarize_segments_with_ai", fake_diarize)
    monkeypatch.setattr(main, "generate_insights", fake_insights)


def wait_for_meeting(client, meeting_id: int, timeout: float = 8.0):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        last = client.get(f"/api/transcriptions/{meeting_id}").json()
        if last.get("status") in {"completed", "failed"}:
            return last
        time.sleep(0.05)
    raise AssertionError(f"meeting {meeting_id} did not reach terminal state: {last}")


def test_upload_normalizes_webm_and_records_duration(audio_tmp_path, monkeypatch):
    patch_providers(monkeypatch)
    with TestClient(main.app) as client:
        response = client.post(
            "/api/transcriptions",
            files={
                "file": (
                    "recording.webm",
                    make_wav(audio_tmp_path),
                    "audio/webm;codecs=opus",
                )
            },
        )
        assert response.status_code == 202, response.text
        data = response.json()
        completed = wait_for_meeting(client, data["id"])
        assert completed["status"] == "completed", completed
        assert completed["duration_seconds"] > 0
        db = main.SessionLocal()
        assert Path(db.get(Transcription, data["id"]).original_audio_path).is_file()
        db.close()


def test_mp3_alias_is_accepted_not_415(audio_tmp_path, monkeypatch):
    patch_providers(monkeypatch)
    with TestClient(main.app) as client:
        response = client.post(
            "/api/transcriptions",
            files={"file": ("recording.mp3", make_wav(audio_tmp_path), "audio/mp3")},
        )
        assert response.status_code == 202, response.text
        wait_for_meeting(client, response.json()["id"])
    assert response.status_code != 415


def test_invalid_audio_returns_422():
    with TestClient(main.app) as client:
        response = client.post(
            "/api/transcriptions",
            files={"file": ("broken.webm", b"not audio", "audio/webm;codecs=opus")},
        )
    assert response.status_code == 422
    assert "Invalid audio file" in response.json()["detail"]


def test_retry_transcription_and_missing_audio(audio_tmp_path, monkeypatch):
    patch_providers(monkeypatch)
    audio_path = audio_tmp_path / "retry.wav"
    audio_path.write_bytes(make_wav(audio_tmp_path))
    db = SessionLocal()
    ready = Transcription(
        filename="retry.wav",
        status="failed",
        original_audio_path=str(audio_path),
        language="vi",
    )
    missing = Transcription(filename="missing.wav", status="failed", language="vi")
    db.add_all([ready, missing])
    db.commit()
    db.refresh(ready)
    db.refresh(missing)
    with TestClient(main.app) as client:
        response = client.post(f"/api/transcriptions/{ready.id}/retry-transcription")
        assert response.status_code == 202, response.text
        assert wait_for_meeting(client, ready.id)["status"] == "completed"
        assert (
            client.post(
                f"/api/transcriptions/{missing.id}/retry-transcription"
            ).status_code
            == 422
        )
        assert (
            client.post("/api/transcriptions/999999/retry-transcription").status_code
            == 404
        )
    db.close()


def test_recovery_requeues_audio_finalizes_legacy_and_fails_empty(monkeypatch):
    monkeypatch.setattr(main, "generate_insights", fake_insights)
    scheduled = []
    monkeypatch.setattr(
        main, "_schedule_transcription", lambda *args: scheduled.append(args)
    )
    monkeypatch.setattr(
        main,
        "_schedule_legacy_transcript_recovery",
        lambda transcription_id, language, template: (
            main.process_legacy_transcript_recovery(
                transcription_id, language, template
            )
        ),
    )
    audio_path = Path(main.AUDIO_DIR) / "recovery-source.webm"
    audio_path.write_bytes(b"audio exists")
    db = SessionLocal()
    audio = Transcription(
        filename="audio",
        status="uploaded",
        original_audio_path=str(audio_path),
        language="vi",
    )
    legacy = Transcription(
        filename="legacy",
        status="processing",
        transcribed_text="Nội dung legacy hợp lệ",
        language="vi",
    )
    empty = Transcription(filename="empty", status="processing", language="vi")
    db.add_all([audio, legacy, empty])
    db.commit()
    db.refresh(audio)
    db.refresh(legacy)
    db.refresh(empty)
    result = main.recover_incomplete_transcriptions()
    db.refresh(audio)
    db.refresh(legacy)
    db.refresh(empty)
    assert audio.id in result["recovered"] and scheduled[0][0] == audio.id
    assert legacy.id in result["recovered"] and legacy.status == "completed"
    assert empty.id in result["failed"] and empty.status == "failed"
    assert "no audio or transcript" in empty.error_message
    db.close()


def test_startup_recovers_legacy_transcript_without_overwriting_segments(monkeypatch):
    patch_providers(monkeypatch)
    original_segments = [
        {
            "start": 0.0,
            "end": 2.5,
            "text": "Speaker one opens the meeting.",
            "speaker": "Alice",
        },
        {
            "start": 2.5,
            "end": 5.0,
            "text": "Speaker two confirms the plan.",
            "speaker": "Bob",
        },
    ]
    db = SessionLocal()
    legacy = Transcription(
        filename="legacy-startup",
        status="processing",
        transcribed_text="Speaker one opens the meeting. Speaker two confirms the plan.",
        language="vi",
        segments=json.dumps(original_segments),
    )
    db.add(legacy)
    db.commit()
    db.refresh(legacy)
    legacy_id = legacy.id
    db.close()

    with TestClient(main.app):
        deadline = time.monotonic() + 3
        is_complete = False
        while time.monotonic() < deadline:
            check_db = SessionLocal()
            recovered = check_db.get(Transcription, legacy_id)
            is_complete = recovered.status == "completed"
            check_db.close()
            if is_complete:
                break
            time.sleep(0.02)
        assert is_complete, "startup recovery task did not complete before timeout"

    check_db = SessionLocal()
    recovered = check_db.get(Transcription, legacy_id)
    assert recovered.status == "completed"
    assert recovered.summary == "Summary"
    assert recovered.error_message is None
    assert json.loads(recovered.segments) == original_segments
    assert len(json.loads(recovered.segments)) >= 2
    check_db.close()
