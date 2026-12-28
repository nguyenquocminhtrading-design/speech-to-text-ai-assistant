import json
import subprocess
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi.testclient import TestClient

import main
from database import LiveSession, SessionLocal, Transcription


def fake_insights(*_args, **_kwargs):
    async def result():
        return {
            "title": "Live test meeting",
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


def patch_providers(monkeypatch):
    async def fake_transcribe(*_args, **_kwargs):
        return {
            "text": "Xin chào cuộc họp live",
            "segments": [{"start": 0.0, "end": 1.0, "text": "Xin chào cuộc họp live"}],
            "language": "vi",
        }

    async def fake_diarize(segments, *_args, **_kwargs):
        return segments

    monkeypatch.setattr(main, "transcribe_audio_file", fake_transcribe)
    monkeypatch.setattr(main, "diarize_segments_with_ai", fake_diarize)
    monkeypatch.setattr(main, "generate_insights", fake_insights)


def make_wav(tmp_path: Path, name: str = "tone.wav") -> Path:
    audio = tmp_path / name
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "-c:a",
            "pcm_s16le",
            str(audio),
        ],
        capture_output=True,
        check=True,
    )
    return audio


def wait_for_meeting(client, meeting_id: int, timeout: float = 8.0):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        last = client.get(f"/api/transcriptions/{meeting_id}").json()
        if last.get("status") in {"completed", "failed"}:
            return last
        time.sleep(0.05)
    raise AssertionError(f"meeting {meeting_id} did not finish: {last}")


def test_live_ws_persists_chunks_and_finalizes(monkeypatch):
    patch_providers(monkeypatch)
    with TestClient(main.app) as client:
        response = client.post(
            "/api/live-sessions",
            json={
                "language": "vi",
                "source": "microphone",
                "template": "standard",
                "participants": "An, Binh",
                "title": "Live WS",
            },
        )
        assert response.status_code == 200, response.text
        data = response.json()
        session_id, meeting_id = data["session_id"], data["meeting_id"]
        with client.websocket_connect(f"/ws/live/{session_id}") as ws:
            ready = ws.receive_json()
            assert ready["type"] == "ready"
            ws.send_text(json.dumps({"type": "audio", "sequence": 0}))
            ws.send_bytes(b"part-0")
            ack0 = ws.receive_json()
            assert ack0 == {"type": "ack", "sequence": 0, "bytes": 6}

            ws.send_text(json.dumps({"type": "audio", "sequence": 0}))
            ws.send_bytes(b"dup")
            dup = ws.receive_json()
            assert dup["status"] == "duplicate_chunk"

            ws.send_text(json.dumps({"type": "audio", "sequence": 1}))
            ws.send_bytes(b"part-1")
            ack1 = ws.receive_json()
            assert ack1["sequence"] == 1

            ws.send_text(json.dumps({"type": "stop"}))
            status_msg = ws.receive_json()
            assert (
                status_msg["type"] == "status" and status_msg["status"] == "finalizing"
            )
            finalizing = ws.receive_json()
            assert finalizing["type"] == "finalizing"
            assert finalizing["meeting_id"] == meeting_id

        done = wait_for_meeting(client, meeting_id)
        assert done["status"] == "completed", done
        assert done["transcribed_text"]
        audio_path = Path(
            done["audio_url"] and main.AUDIO_DIR / str(meeting_id) / "recording.webm"
        )
        assert audio_path.is_file()
        assert audio_path.read_bytes() == b"part-0part-1"
        manifest = (
            (main.AUDIO_DIR / str(meeting_id) / "chunks.jsonl")
            .read_text(encoding="utf-8")
            .strip()
            .splitlines()
        )
        assert len(manifest) == 2
        db = SessionLocal()
        session = db.get(LiveSession, session_id)
        assert session.status == "finalizing"
        assert session.last_sequence == 1
        db.close()


def test_live_ws_disconnect_queues_finalize(monkeypatch):
    patch_providers(monkeypatch)
    with TestClient(main.app) as client:
        data = client.post("/api/live-sessions", json={"language": "vi"}).json()
        session_id, meeting_id = data["session_id"], data["meeting_id"]
        with client.websocket_connect(f"/ws/live/{session_id}") as ws:
            assert ws.receive_json()["type"] == "ready"
            ws.send_text(json.dumps({"type": "audio", "sequence": 0}))
            ws.send_bytes(b"partial-audio")
            assert ws.receive_json()["type"] == "ack"
        # leaving the context disconnects without 'stop'; server must finalize saved audio
        done = wait_for_meeting(client, meeting_id)
        assert done["status"] == "completed", done
        assert done["transcribed_text"]
        audio_path = main.AUDIO_DIR / str(meeting_id) / "recording.webm"
        assert audio_path.is_file() and audio_path.read_bytes() == b"partial-audio"


def test_startup_recovers_interrupted_recording_and_empty_recording(
    monkeypatch, tmp_path
):
    patch_providers(monkeypatch)
    wav = make_wav(tmp_path, "interrupted.wav")
    db = SessionLocal()
    with_audio = Transcription(
        filename="interrupted.wav",
        status="recording",
        pipeline_stage="recording",
        original_audio_path=str(wav),
        language="vi",
        template="standard",
    )
    without_audio = Transcription(
        filename="empty-recording.wav",
        status="recording",
        pipeline_stage="recording",
        language="vi",
        template="standard",
    )
    db.add_all([with_audio, without_audio])
    db.commit()
    db.refresh(with_audio)
    db.refresh(without_audio)
    audio_id, empty_id = with_audio.id, without_audio.id
    db.close()

    with TestClient(main.app) as client:
        done = wait_for_meeting(client, audio_id)
        assert done["status"] == "completed", done
        empty = client.get(f"/api/transcriptions/{empty_id}").json()
        assert empty["status"] == "failed"
        assert "without audio" in (empty["error_message"] or "")


def test_watchdog_requeues_stale_running_job(monkeypatch, tmp_path):
    patch_providers(monkeypatch)
    monkeypatch.setattr(main, "JOB_STALE_SECONDS", 0.05)
    wav = make_wav(tmp_path, "stale.wav")
    db = SessionLocal()
    stale = Transcription(
        filename="stale.wav",
        status="processing",
        pipeline_stage="transcribing",
        job_state="running",
        job_attempts=1,
        last_heartbeat=datetime.now(timezone.utc) - timedelta(minutes=5),
        original_audio_path=str(wav),
        language="vi",
        template="standard",
    )
    db.add(stale)
    db.commit()
    db.refresh(stale)
    stale_id = stale.id
    db.close()

    with TestClient(main.app) as client:
        done = wait_for_meeting(client, stale_id)
        assert done["status"] == "completed", done
        db = SessionLocal()
        row = db.get(Transcription, stale_id)
        assert row.job_attempts >= 2
        assert row.job_state == "done"
        db.close()
