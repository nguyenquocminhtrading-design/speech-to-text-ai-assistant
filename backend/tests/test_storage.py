import io
import json
import shutil
import sqlite3
import zipfile
from pathlib import Path

from fastapi.testclient import TestClient
from sqlalchemy import create_engine

import main
from database import Base, SessionLocal, Task, Transcription
from storage import backup_database, migrate_legacy_data

PROJECT_ROOT = Path(__file__).resolve().parents[2]


def test_backup_database_creates_verified_copy(tmp_path):
    db_path = tmp_path / "source.db"
    with sqlite3.connect(db_path) as conn:
        conn.execute("create table t (id integer primary key, v text)")
        conn.execute("insert into t (v) values ('hello')")
    backup = backup_database("test", db_path=db_path, backup_dir=tmp_path / "backups")
    assert backup is not None and backup.is_file()
    with sqlite3.connect(backup) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert conn.execute("select v from t").fetchone()[0] == "hello"


def test_migrate_legacy_copies_all_15_records_and_is_idempotent(tmp_path):
    legacy_source = PROJECT_ROOT / "backend" / "database.db"
    assert legacy_source.is_file()
    legacy_copy = tmp_path / "legacy.db"
    with sqlite3.connect(f"file:{legacy_source.as_posix()}?mode=ro", uri=True) as src:
        with sqlite3.connect(legacy_copy) as dst:
            src.backup(dst)
    target = tmp_path / "target.db"
    engine = create_engine(f"sqlite:///{target.as_posix()}")
    Base.metadata.create_all(bind=engine)
    backup_dir = tmp_path / "backups"

    report = migrate_legacy_data(legacy_copy, target, backup_dir)
    assert report["migrated_transcriptions"] == 15
    assert report["migrated_tasks"] == 22
    assert Path(report["backup_legacy"]).is_file()
    with sqlite3.connect(target) as conn:
        assert conn.execute("select count(*) from transcriptions").fetchone()[0] == 15
        assert conn.execute("select count(*) from tasks").fetchone()[0] == 22
        row = conn.execute(
            "select status, transcribed_text from transcriptions where id=15"
        ).fetchone()
        assert row[0] == "processing"
        assert row[1] and len(row[1]) == 8445

    second = migrate_legacy_data(legacy_copy, target, backup_dir)
    assert second["migrated_transcriptions"] == 0
    assert second["skipped_transcriptions"] == 15
    assert second["migrated_tasks"] == 0
    assert second["skipped_tasks"] == 22
    with sqlite3.connect(target) as conn:
        assert conn.execute("select count(*) from transcriptions").fetchone()[0] == 15
        assert conn.execute("select count(*) from tasks").fetchone()[0] == 22


def test_export_record_zip_contains_audio_transcript_report_tasks(tmp_path):
    audio = tmp_path / "rec.wav"
    audio.write_bytes(b"fake-audio-bytes")
    db = SessionLocal()
    item = Transcription(
        filename="rec.wav",
        title="Export Test",
        language="vi",
        status="completed",
        original_audio_path=str(audio),
        transcribed_text="Xin chào",
        summary="Tóm tắt",
        key_points=json.dumps(["Điểm 1"], ensure_ascii=False),
        decisions=json.dumps(["Quyết định 1"], ensure_ascii=False),
        action_items=json.dumps(
            [
                {
                    "task": "Việc 1",
                    "owner": "An",
                    "due_date": "Thứ 6",
                    "priority": "high",
                }
            ],
            ensure_ascii=False,
        ),
        meeting_minute=json.dumps(
            {
                "facilitator": "An",
                "attendees": ["An"],
                "agenda": ["Mục 1"],
                "discussion_notes": [
                    {"agenda_item": "Mục 1", "notes": "N", "conclusion": "C"}
                ],
                "resolutions": ["OK"],
            },
            ensure_ascii=False,
        ),
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    db.add(Task(meeting_id=item.id, task="Việc 1", owner="An"))
    db.commit()
    meeting_id = item.id
    db.close()

    with TestClient(main.app) as client:
        response = client.get(f"/api/transcriptions/{meeting_id}/export")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/zip")
    with zipfile.ZipFile(io.BytesIO(response.content)) as zf:
        names = set(zf.namelist())
        assert "audio.wav" in names
        assert "transcript.json" in names
        assert "transcript.txt" in names
        assert "report.md" in names
        assert "minute.docx" in names
        assert "tasks.json" in names
        data = json.loads(zf.read("transcript.json"))
        assert data["title"] == "Export Test"
        assert "Tóm tắt" in zf.read("report.md").decode("utf-8")
