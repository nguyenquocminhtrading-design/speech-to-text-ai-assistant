import asyncio
import json
import logging
import mimetypes
import os
import time
import uuid
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timezone
from pathlib import Path

from fastapi import (
    BackgroundTasks,
    Depends,
    FastAPI,
    File,
    Form,
    HTTPException,
    Query,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from sqlalchemy import func
from sqlalchemy.orm import Session

import config
from audio_service import get_audio_duration
from database import LiveSession, SessionLocal, Task, Transcription, get_db
from report_docx import generate_meeting_minute_docx
from stt_service import (
    answer_meeting_question,
    detect_language,
    diarize_segments_with_ai,
    generate_insights,
    transcribe_audio_file,
)
from stt_providers import get_stt_health

VALID_TEMPLATES = {"standard", "minutes", "actions", "brief"}

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
logger = logging.getLogger(__name__)

AUDIO_DIR = Path(os.getenv("AUDIO_STORAGE_PATH", str(config.AUDIO_DIR)))
AUDIO_DIR.mkdir(parents=True, exist_ok=True)
TRASH_DIR = AUDIO_DIR / "_trash"
MAX_UPLOAD_BYTES = int(
    os.getenv("MAX_UPLOAD_BYTES", str(500 * 1024 * 1024))
)  # 500MB supported via auto-chunking pipeline
ALLOWED_TYPES = {
    "audio/webm",
    "audio/wav",
    "audio/x-wav",
    "audio/mpeg",
    "audio/mp4",
    "audio/x-m4a",
    "audio/ogg",
    "audio/oga",
    "audio/mpga",
}
ALLOWED_EXTENSIONS = {
    ".webm",
    ".wav",
    ".mp3",
    ".m4a",
    ".mp4",
    ".ogg",
    ".oga",
    ".mpeg",
    ".mpga",
}
EXTENSION_AUDIO_TYPES = {
    ".webm": "audio/webm",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".mpeg": "audio/mpeg",
    ".mpga": "audio/mpga",
}
WORKER_POLL_SECONDS = float(os.getenv("WORKER_POLL_SECONDS", "0.5"))
JOB_STALE_SECONDS = float(os.getenv("JOB_STALE_SECONDS", str(15 * 60)))
MAX_JOB_ATTEMPTS = int(os.getenv("MAX_JOB_ATTEMPTS", "3"))
ACTIVE_JOBS: set[int] = set()
PENDING_JOBS: set[int] = set()
RECOVERY_TASKS: set[asyncio.Task] = set()
WORKER_TASK: asyncio.Task | None = None
WORKER_EVENT: asyncio.Event | None = None


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Prepare canonical storage, migrate/backup, start worker, recover rows."""
    storage_prep()
    start_worker()
    try:
        result = recover_incomplete_transcriptions()
        if result.get("recovered") or result.get("failed"):
            logger.info("recovered incomplete transcriptions: %s", result)
        yield
    finally:
        await stop_worker()


def storage_prep() -> None:
    """Run legacy migration/backup only for the canonical data directory (never in tests)."""
    try:
        from storage import ensure_daily_backup, migrate_legacy_data

        target = config.database_file_from_url(
            os.getenv("DATABASE_URL") or config.DEFAULT_DATABASE_URL
        )
        canonical = target.resolve() == config.DB_PATH.resolve()
        if not canonical:
            return
        config.ensure_dirs()
        legacy = Path(__file__).resolve().parent / "database.db"
        if legacy.is_file() and os.getenv("DISABLE_LEGACY_MIGRATION") != "1":
            report = migrate_legacy_data(legacy, target, config.BACKUP_DIR)
            if report.get("migrated_transcriptions"):
                logger.info("legacy_data_migrated %s", report)
        ensure_daily_backup(db_path=target, backup_dir=config.BACKUP_DIR)
    except Exception:
        logger.exception("storage_prep_failed")


app = FastAPI(title="Speech to Text API", version="1.0.0", lifespan=lifespan)
origins = [
    x.strip()
    for x in os.getenv(
        "FRONTEND_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000"
    ).split(",")
    if x.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PATCH", "DELETE"],
    allow_headers=["*"],
)


def _normalize_audio_type(filename: str | None, content_type: str | None) -> str:
    """Normalize browser MIME variants and infer absent generic types from extension."""
    base = (content_type or "").split(";", 1)[0].strip().lower()
    base = {"audio/mp3": "audio/mpeg", "audio/x-m4a": "audio/mp4"}.get(base, base)
    suffix = Path(filename or "").suffix.lower()
    if base in {"", "application/octet-stream"}:
        base = EXTENSION_AUDIO_TYPES.get(suffix, "")
    if base not in ALLOWED_TYPES:
        supported = ", ".join(sorted(ALLOWED_TYPES))
        raise HTTPException(
            415, f"Unsupported audio type. Supported types: {supported}"
        )
    return base


def _validate_saved_audio(path: Path) -> float:
    duration = get_audio_duration(path)
    if duration <= 0:
        path.unlink(missing_ok=True)
        raise HTTPException(
            422, "Invalid audio file: ffprobe could not read a positive duration"
        )
    return duration


def _iso_utc(dt: datetime | None) -> str | None:
    if not dt:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


def wake_worker() -> None:
    """Wake the durable transcription worker (no-op outside an event loop)."""
    event = WORKER_EVENT
    if event is not None:
        event.set()


def _utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _claim_next_job() -> dict | None:
    """Atomically claim the next queued transcription job and reap stale jobs."""
    db = SessionLocal()
    try:
        now = _now_utc()
        running = (
            db.query(Transcription).filter(Transcription.job_state == "running").all()
        )
        for row in running:
            heartbeat = _utc(row.last_heartbeat or row.updated_at)
            if (
                heartbeat is None
                or (now - heartbeat).total_seconds() <= JOB_STALE_SECONDS
            ):
                continue
            if (row.job_attempts or 0) >= MAX_JOB_ATTEMPTS:
                row.status = "failed"
                row.job_state = "failed"
                row.pipeline_stage = "failed"
                row.error_message = "Processing timed out repeatedly."
                row.job_error = row.error_message
            else:
                row.job_state = "queued"
                row.status = "processing"
                row.pipeline_stage = "queued"
                row.last_heartbeat = None
        if running:
            db.commit()

        while True:
            row = (
                db.query(Transcription)
                .filter(Transcription.job_state == "queued")
                .order_by(Transcription.updated_at.asc(), Transcription.id.asc())
                .first()
            )
            if row is None:
                return None
            path = Path(row.original_audio_path) if row.original_audio_path else None
            if not path or not path.is_file() or path.stat().st_size <= 0:
                row.status = "failed"
                row.job_state = "failed"
                row.pipeline_stage = "failed"
                row.error_message = "Audio file is missing."
                row.job_error = row.error_message
                db.commit()
                continue
            row.job_state = "running"
            row.status = "processing"
            row.pipeline_stage = "transcribing"
            row.job_attempts = (row.job_attempts or 0) + 1
            row.job_error = None
            row.error_message = None
            row.last_heartbeat = now
            row.updated_at = now
            db.commit()
            return {
                "id": row.id,
                "file_path": str(path),
                "language": row.language or "auto",
                "vocabulary_hint": row.participants or "",
                "template": row.template or "standard",
            }
    finally:
        db.close()


async def _worker_loop() -> None:
    while True:
        did_work = False
        try:
            job = _claim_next_job()
            if job:
                did_work = True
                await asyncio.to_thread(
                    process_transcription,
                    job["id"],
                    job["file_path"],
                    job["language"],
                    job["vocabulary_hint"],
                    job["template"],
                )
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("transcription_worker_loop_error")
        if did_work:
            await asyncio.sleep(0)
            continue
        event = WORKER_EVENT
        if event is None:
            await asyncio.sleep(WORKER_POLL_SECONDS)
            continue
        event.clear()
        try:
            await asyncio.wait_for(event.wait(), timeout=WORKER_POLL_SECONDS)
        except asyncio.TimeoutError:
            pass


def start_worker() -> None:
    global WORKER_TASK, WORKER_EVENT
    if WORKER_TASK is not None and not WORKER_TASK.done():
        return
    WORKER_EVENT = asyncio.Event()
    WORKER_TASK = asyncio.create_task(_worker_loop(), name="transcription-worker")


async def stop_worker() -> None:
    global WORKER_TASK, WORKER_EVENT
    task = WORKER_TASK
    WORKER_TASK = None
    if task is not None:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
    WORKER_EVENT = None


def enqueue_transcription_job(
    transcription_id: int,
    file_path: str | None = None,
    vocabulary_hint: str = "",
    template: str | None = None,
) -> None:
    """Persist a queued job and wake the worker; safe to call from any thread."""
    db = SessionLocal()
    try:
        item = db.get(Transcription, transcription_id)
        if item is None:
            return
        if file_path and not item.original_audio_path:
            item.original_audio_path = file_path
        if vocabulary_hint and not item.participants:
            item.participants = vocabulary_hint
        if template:
            item.template = template
        item.status = "processing"
        item.pipeline_stage = "queued"
        item.job_state = "queued"
        item.job_error = None
        item.error_message = None
        item.updated_at = _now_utc()
        db.commit()
    finally:
        db.close()
    wake_worker()


def serialize(item: Transcription) -> dict:
    try:
        segments = json.loads(item.segments or "[]")
    except json.JSONDecodeError:
        segments = []
    try:
        action_items = json.loads(item.action_items or "[]")
    except json.JSONDecodeError:
        action_items = (
            [
                {
                    "task": item.action_items,
                    "deliverable": None,
                    "owner": None,
                    "due_date": None,
                    "priority": "medium",
                }
            ]
            if item.action_items
            else []
        )

    def json_list(value):
        try:
            parsed = json.loads(value or "[]")
            return parsed if isinstance(parsed, list) else []
        except json.JSONDecodeError:
            return []

    def json_value(value):
        try:
            return json.loads(value) if value else None
        except (TypeError, json.JSONDecodeError):
            return None

    return {
        "id": item.id,
        "filename": item.filename,
        "language": item.language or "vi",
        "title": item.title,
        "transcribed_text": item.transcribed_text,
        "summary": item.summary,
        "segments": segments,
        "key_points": json_list(item.key_points),
        "decisions": json_list(item.decisions),
        "action_items": action_items,
        "topics": json_list(item.topics),
        "sentiment": item.sentiment or "",
        "next_meeting_agenda": json_list(item.next_meeting_agenda),
        "meeting_minute": json_value(item.meeting_minute),
        "status": item.status,
        "pipeline_stage": item.pipeline_stage,
        "job_state": item.job_state,
        "provider_used": item.provider_used,
        "device_used": item.device_used,
        "duration_seconds": item.duration_seconds,
        "error_message": item.error_message,
        "folder": item.folder,
        "is_shared": bool(item.is_shared),
        "source": item.source,
        "template": item.template,
        "created_at": _iso_utc(item.created_at),
        "updated_at": _iso_utc(item.updated_at),
        "audio_url": f"/api/transcriptions/{item.id}/audio"
        if item.original_audio_path
        else None,
    }


def serialize_task(item: Task) -> dict:
    return {
        "id": item.id,
        "meeting_id": item.meeting_id,
        "task": item.task,
        "deliverable": getattr(item, "deliverable", None),
        "owner": item.owner,
        "due_date": item.due_date,
        "status": item.status,
        "created_at": _iso_utc(item.created_at),
        "completed_at": _iso_utc(item.completed_at),
    }


def create_tasks(db, meeting_id, items):
    existing = {
        x.task.strip().lower()
        for x in db.query(Task).filter(Task.meeting_id == meeting_id).all()
    }
    for item in items:
        if isinstance(item, dict):
            task_text = str(item.get("task", "")).strip()
            deliverable = (
                str(
                    item.get("deliverable") or item.get("expected_deliverable") or ""
                ).strip()
                or None
            )
            owner = item.get("owner")
            due_date = item.get("due_date")
        else:
            task_text = str(item).strip()
            deliverable = None
            owner = None
            due_date = None
        if not task_text or task_text.lower() in existing:
            continue
        db.add(
            Task(
                meeting_id=meeting_id,
                task=task_text,
                deliverable=deliverable,
                owner=owner,
                due_date=due_date,
            )
        )
        existing.add(task_text.lower())


def _apply_insights(item: Transcription, insights: dict) -> None:
    """Write a normalized insights payload onto a Transcription row."""
    item.title = insights["title"]
    item.summary = insights["summary"]
    item.key_points = json.dumps(insights["key_points"], ensure_ascii=False)
    item.decisions = json.dumps(insights["decisions"], ensure_ascii=False)
    item.action_items = json.dumps(insights["action_items"], ensure_ascii=False)
    item.topics = json.dumps(insights["topics"], ensure_ascii=False)
    item.sentiment = insights["sentiment"]
    item.next_meeting_agenda = json.dumps(
        insights["next_meeting_agenda"], ensure_ascii=False
    )
    item.meeting_minute = json.dumps(insights.get("meeting_minute"), ensure_ascii=False)


def _touch_job(db, item: Transcription, stage: str) -> None:
    item.pipeline_stage = stage
    item.last_heartbeat = _now_utc()
    item.updated_at = _now_utc()
    db.commit()


def process_transcription(
    transcription_id: int,
    file_path: str,
    language: str = "auto",
    vocabulary_hint: str = "",
    template: str = "standard",
) -> None:
    if transcription_id in ACTIVE_JOBS:
        return
    ACTIVE_JOBS.add(transcription_id)
    db = SessionLocal()
    item = db.get(Transcription, transcription_id)
    try:
        if item is None:
            return
        item.status = "processing"
        item.job_state = "running"
        item.pipeline_stage = "transcribing"
        item.job_error = None
        item.error_message = None
        item.last_heartbeat = _now_utc()
        item.original_audio_path = file_path
        db.commit()
        actual_duration = get_audio_duration(file_path)
        if actual_duration > 0:
            item.duration_seconds = max(1, round(actual_duration))
        result = asyncio.run(
            transcribe_audio_file(file_path, language, vocabulary_hint)
        )
        resolved_lang = result.get("language") or (
            "vi" if language == "auto" else language
        )
        item.language = resolved_lang
        item.transcribed_text = result["text"]
        item.provider_used = result.get("provider_used")
        item.device_used = result.get("device_used")
        raw_segments = result["segments"]
        item.segments = json.dumps(raw_segments, ensure_ascii=False)
        _touch_job(db, item, "diarizing")
        if raw_segments:
            try:
                raw_segments = asyncio.run(
                    diarize_segments_with_ai(
                        raw_segments, resolved_lang, vocabulary_hint
                    )
                )
                item.segments = json.dumps(raw_segments, ensure_ascii=False)
            except Exception:
                logger.exception(
                    "Diarization failed for transcription %s", transcription_id
                )
        item.pipeline_stage = "analyzing"
        item.last_heartbeat = _now_utc()
        db.commit()
        insights_error = None
        if result["text"]:
            try:
                insights = asyncio.run(
                    generate_insights(result["text"], resolved_lang, template)
                )
                _apply_insights(item, insights)
                create_tasks(db, item.id, insights["action_items"])
            except Exception:
                logger.exception(
                    "Insights failed for transcription %s", transcription_id
                )
                insights_error = "Transcript completed, but insights generation failed."
                item.error_message = insights_error
        item.status = "completed" if result["text"] else "failed"
        item.job_state = "done" if result["text"] else "failed"
        item.pipeline_stage = "completed" if result["text"] else "failed"
        item.job_error = None if result["text"] else "No speech detected."
        if not result["text"]:
            item.error_message = "No speech detected."
        item.last_heartbeat = _now_utc()
        db.commit()
    except Exception as exc:
        logger.exception("Processing failed for transcription %s", transcription_id)
        db.rollback()
        item = db.get(Transcription, transcription_id)
        if item is not None:
            item.status = "failed"
            item.job_state = "failed"
            item.pipeline_stage = "failed"
            item.job_error = str(exc)[:1000]
            item.error_message = str(exc)[:1000]
            item.last_heartbeat = _now_utc()
            db.commit()
    finally:
        db.close()
        ACTIVE_JOBS.discard(transcription_id)


def _schedule_transcription(
    transcription_id: int,
    file_path: str,
    language: str,
    vocabulary_hint: str,
    template: str,
) -> None:
    """Queue a durable DB job for the background worker (worker picks it up)."""
    enqueue_transcription_job(transcription_id, file_path, vocabulary_hint, template)


def process_legacy_transcript_recovery(
    item_id: int, language: str = "auto", template: str = "standard"
) -> None:
    """Generate insights for a legacy transcript without rewriting its saved segments."""
    db = SessionLocal()
    try:
        item = db.get(Transcription, item_id)
        if item is None:
            return
        text = (item.transcribed_text or "").strip()
        if not text:
            item.status = "failed"
            item.error_message = "Recovered incomplete record: no transcript"
            db.commit()
            return

        resolved_lang = language if language in {"vi", "en"} else detect_language(text)
        item.language = resolved_lang
        try:
            insights = asyncio.run(generate_insights(text, resolved_lang, template))
            _apply_insights(item, insights)
            create_tasks(db, item.id, insights["action_items"])
            item.error_message = None
        except Exception:
            # Keep the transcript and its original speaker/timing segments for retry.
            logger.exception("legacy_recovery_insights_failed meeting_id=%s", item.id)
            item.error_message = "Transcript recovered, but insights generation failed."
        item.status = "completed"
        db.commit()
    except Exception as exc:
        logger.exception(
            "process_legacy_transcript_recovery failed for meeting %s", item_id
        )
        db.rollback()
        item = db.get(Transcription, item_id)
        if item is not None:
            item.error_message = f"Transcript recovered, but insights generation failed: {str(exc)[:900]}"
            item.status = (
                "completed" if (item.transcribed_text or "").strip() else "failed"
            )
            db.commit()
    finally:
        db.close()


def _schedule_legacy_transcript_recovery(
    transcription_id: int, language: str, template: str
) -> None:
    """Run legacy transcript recovery off the startup event loop, once per row."""
    if transcription_id in ACTIVE_JOBS or transcription_id in PENDING_JOBS:
        return
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        process_legacy_transcript_recovery(transcription_id, language, template)
        return
    PENDING_JOBS.add(transcription_id)

    async def run() -> None:
        try:
            await asyncio.to_thread(
                process_legacy_transcript_recovery, transcription_id, language, template
            )
        finally:
            PENDING_JOBS.discard(transcription_id)

    task = asyncio.create_task(run())
    RECOVERY_TASKS.add(task)
    task.add_done_callback(RECOVERY_TASKS.discard)


def recover_incomplete_transcriptions() -> dict[str, list[int]]:
    """Recover recording/uploaded/processing/queued rows at startup safely."""
    db = SessionLocal()
    recovered: list[int] = []
    failed: list[int] = []
    try:
        rows = (
            db.query(Transcription)
            .filter(
                Transcription.status.in_(
                    ("recording", "uploaded", "processing", "queued")
                )
            )
            .all()
        )
        for item in rows:
            if item.id in ACTIVE_JOBS:
                continue
            path = Path(item.original_audio_path) if item.original_audio_path else None
            has_audio = bool(path and path.is_file() and path.stat().st_size > 0)
            if item.status == "recording":
                if has_audio:
                    item.status = "processing"
                    item.error_message = None
                    db.commit()
                    _schedule_transcription(
                        item.id,
                        str(path),
                        item.language or "auto",
                        item.participants or "",
                        item.template or "standard",
                    )
                    recovered.append(item.id)
                else:
                    item.status = "failed"
                    item.job_state = "failed"
                    item.pipeline_stage = "failed"
                    item.error_message = (
                        "Recovered interrupted recording without audio."
                    )
                    db.commit()
                    failed.append(item.id)
                continue
            if has_audio:
                if item.job_state == "running":
                    continue  # owned by the worker; the stale-job watchdog will release it
                if item.job_state != "queued":
                    item.status = "processing"
                    item.error_message = None
                    db.commit()
                    _schedule_transcription(
                        item.id,
                        str(path),
                        item.language or "auto",
                        item.participants or "",
                        item.template or "standard",
                    )
                    recovered.append(item.id)
                else:
                    wake_worker()
            elif (item.transcribed_text or "").strip():
                if item.id in PENDING_JOBS:
                    continue
                item.status = "processing"
                item.error_message = None
                db.commit()
                _schedule_legacy_transcript_recovery(
                    item.id, item.language or "auto", item.template or "standard"
                )
                recovered.append(item.id)
            else:
                item.status = "failed"
                item.job_state = "failed"
                item.pipeline_stage = "failed"
                item.error_message = (
                    "Recovered incomplete record: no audio or transcript"
                )
                db.commit()
                failed.append(item.id)
        return {"recovered": recovered, "failed": failed}
    finally:
        db.close()


@app.get("/health")
def health():
    try:
        stt = get_stt_health()
    except Exception as exc:  # pragma: no cover - health must never crash
        stt = {"error": str(exc)[:200]}
    return {
        "status": "ok",
        "stt_configured": bool(
            os.getenv("GROQ_API_KEY") or os.getenv("OPENAI_API_KEY")
        ),
        "data_dir_writable": os.access(str(AUDIO_DIR), os.W_OK),
        "stt": stt,
    }


@app.post("/api/transcriptions", status_code=202)
async def upload_audio(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    language: str = Form("auto"),
    title: str | None = Form(None),
    duration_seconds: int | None = Form(None),
    participants: str | None = Form(None),
    folder: str | None = Form(None),
    template: str | None = Form("standard"),
    db: Session = Depends(get_db),
):
    if language not in {"vi", "en", "auto"}:
        raise HTTPException(422, "language must be vi, en, or auto")
    if template not in VALID_TEMPLATES:
        raise HTTPException(
            422, f"template must be one of: {', '.join(sorted(VALID_TEMPLATES))}"
        )
    _normalize_audio_type(file.filename, file.content_type)
    suffix = Path(file.filename or "recording.webm").suffix.lower() or ".webm"
    if suffix not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            415,
            f"Unsupported audio extension. Allowed: {', '.join(sorted(ALLOWED_EXTENSIONS))}",
        )
    target = AUDIO_DIR / f"{uuid.uuid4().hex}{suffix}"
    size = 0
    try:
        with target.open("wb") as buffer:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise HTTPException(413, "Audio file is too large")
                buffer.write(chunk)
    except Exception:
        target.unlink(missing_ok=True)
        raise
    actual_duration = _validate_saved_audio(target)
    item = Transcription(
        filename=file.filename,
        language=language,
        title=title,
        duration_seconds=max(1, round(actual_duration))
        if actual_duration > 0
        else duration_seconds,
        original_audio_path=str(target),
        status="uploaded",
        pipeline_stage="queued",
        job_state="queued",
        job_attempts=0,
        participants=(participants or "").strip() or None,
        folder=(folder or "").strip() or None,
        template=template,
        source="upload",
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    wake_worker()
    return serialize(item)


@app.get("/api/transcriptions")
def get_transcriptions(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    search: str | None = None,
    status: str | None = None,
    language: str | None = None,
    folder: str | None = None,
    shared: bool | None = Query(None),
    db: Session = Depends(get_db),
):
    limit = min(max(limit, 1), 100)
    query = db.query(Transcription)
    if search:
        term = f"%{search.strip()}%"
        query = query.filter(
            (Transcription.title.ilike(term))
            | (Transcription.transcribed_text.ilike(term))
            | (Transcription.summary.ilike(term))
        )
    if status:
        query = query.filter(Transcription.status == status)
    if language:
        if language not in {"vi", "en"}:
            raise HTTPException(422, "language must be vi or en")
        query = query.filter(Transcription.language == language)
    if folder:
        query = query.filter(Transcription.folder == folder.strip())
    if shared is True:
        query = query.filter(Transcription.is_shared == 1)
    items = (
        query.order_by(Transcription.created_at.desc())
        .offset(offset)
        .limit(limit)
        .all()
    )
    return [serialize(item) for item in items]


@app.get("/api/folders")
def get_folders(db: Session = Depends(get_db)):
    rows = (
        db.query(Transcription.folder, func.count(Transcription.id))
        .filter(Transcription.folder.isnot(None), Transcription.folder != "")
        .group_by(Transcription.folder)
        .order_by(func.count(Transcription.id).desc())
        .all()
    )
    return [{"folder": name, "count": count} for name, count in rows]


@app.get("/api/usage")
def get_usage(db: Session = Depends(get_db)):
    month_start = datetime.now(timezone.utc).replace(
        day=1, hour=0, minute=0, second=0, microsecond=0
    )
    total_seconds = (
        db.query(func.coalesce(func.sum(Transcription.duration_seconds), 0))
        .filter(Transcription.created_at >= month_start)
        .scalar()
    )
    return {"minutes_used": int(total_seconds or 0) // 60, "minutes_limit": 300}


@app.get("/api/transcriptions/{transcription_id}")
def get_transcription(transcription_id: int, db: Session = Depends(get_db)):
    item = db.get(Transcription, transcription_id)
    if not item:
        raise HTTPException(404, "Transcription not found")
    return serialize(item)


@app.get("/api/transcriptions/{transcription_id}/minute.docx")
def download_minute_docx(transcription_id: int, db: Session = Depends(get_db)):
    item = db.get(Transcription, transcription_id)
    if not item:
        raise HTTPException(404, "Transcription not found")
    if not item.meeting_minute:
        raise HTTPException(422, "No meeting minute available for this meeting")
    data = generate_meeting_minute_docx(serialize(item))
    safe_title = "".join(
        ch if ch.isalnum() else "-" for ch in (item.title or "meeting")
    )[:60].strip("-")
    filename = f"meeting-minute-{safe_title or item.id}.docx"
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/transcriptions/{transcription_id}/audio")
def get_audio(transcription_id: int, db: Session = Depends(get_db)):
    item = db.get(Transcription, transcription_id)
    if (
        not item
        or not item.original_audio_path
        or not Path(item.original_audio_path).is_file()
    ):
        raise HTTPException(404, "Audio not found")
    media_type = (
        mimetypes.guess_type(item.original_audio_path)[0] or "application/octet-stream"
    )
    return FileResponse(item.original_audio_path, media_type=media_type)


@app.post("/api/transcriptions/{transcription_id}/audio")
async def attach_audio(
    transcription_id: int, file: UploadFile = File(...), db: Session = Depends(get_db)
):
    """Attach a recording (e.g. MediaRecorder capture) to an already-created meeting."""
    item = db.get(Transcription, transcription_id)
    if not item:
        raise HTTPException(404, "Transcription not found")
    _normalize_audio_type(file.filename, file.content_type)
    suffix = Path(file.filename or "recording.webm").suffix.lower() or ".webm"
    if suffix not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            415,
            f"Unsupported audio extension. Allowed: {', '.join(sorted(ALLOWED_EXTENSIONS))}",
        )
    target = AUDIO_DIR / f"{uuid.uuid4().hex}{suffix}"
    size = 0
    try:
        with target.open("wb") as buffer:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise HTTPException(413, "Audio file is too large")
                buffer.write(chunk)
    except Exception:
        target.unlink(missing_ok=True)
        raise
    _validate_saved_audio(target)
    try:
        from storage import move_to_trash

        if item.original_audio_path and Path(item.original_audio_path).is_file():
            move_to_trash(item.original_audio_path, TRASH_DIR)
    except Exception:
        logger.exception("attach_audio_trash_failed id=%s", transcription_id)
    item.original_audio_path = str(target)
    item.status = "processing"
    item.pipeline_stage = "queued"
    item.job_state = "queued"
    item.job_attempts = 0
    item.error_message = None
    item.job_error = None
    db.commit()
    wake_worker()
    return {"ok": True, "audio_url": f"/api/transcriptions/{item.id}/audio"}


@app.get("/api/transcriptions/{transcription_id}/export")
def export_transcription(transcription_id: int, db: Session = Depends(get_db)):
    """Download one complete record bundle (audio + transcripts + report + minute + tasks)."""
    import io
    import zipfile

    item = db.get(Transcription, transcription_id)
    if not item:
        raise HTTPException(404, "Transcription not found")
    payload = serialize(item)
    md = [
        f"# {payload.get('title') or 'Meeting'}",
        "",
        f"- Ngôn ngữ: {payload.get('language') or ''}",
        f"- Thời lượng (giây): {payload.get('duration_seconds')}",
        f"- Ngày tạo: {payload.get('created_at') or ''}",
        f"- Provider: {payload.get('provider_used') or 'n/a'} / {payload.get('device_used') or 'n/a'}",
        "",
        "## Tóm tắt",
        payload.get("summary") or "_Chưa có_",
        "",
        "## Điểm chính",
        *[f"- {x}" for x in payload.get("key_points") or []],
        "",
        "## Quyết định",
        *[f"- {x}" for x in payload.get("decisions") or []],
        "",
        "## Action items",
    ]
    for action in payload.get("action_items") or []:
        if isinstance(action, dict):
            md.append(
                f"- {action.get('task', '')} | owner: {action.get('owner')} | due: {action.get('due_date')} | priority: {action.get('priority')}"
            )
        else:
            md.append(f"- {action}")
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as zf:
        if item.original_audio_path and Path(item.original_audio_path).is_file():
            audio_path = Path(item.original_audio_path)
            zf.write(audio_path, arcname=f"audio{audio_path.suffix or '.webm'}")
        zf.writestr(
            "transcript.json", json.dumps(payload, ensure_ascii=False, indent=2)
        )
        zf.writestr("transcript.txt", payload.get("transcribed_text") or "")
        zf.writestr("report.md", "\n".join(md) + "\n")
        if item.meeting_minute:
            try:
                zf.writestr("minute.docx", generate_meeting_minute_docx(payload))
            except Exception:
                logger.exception("export_minute_docx_failed id=%s", transcription_id)
        tasks = db.query(Task).filter(Task.meeting_id == transcription_id).all()
        zf.writestr(
            "tasks.json",
            json.dumps(
                [serialize_task(t) for t in tasks], ensure_ascii=False, indent=2
            ),
        )
    safe_title = "".join(
        ch if ch.isalnum() else "-" for ch in (item.title or "meeting")
    )[:60].strip("-") or str(item.id)
    filename = f"record-{safe_title}.zip"
    return Response(
        content=buffer.getvalue(),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.delete("/api/transcriptions/{transcription_id}", status_code=204)
def delete_transcription(transcription_id: int, db: Session = Depends(get_db)):
    item = db.get(Transcription, transcription_id)
    if not item:
        raise HTTPException(404, "Transcription not found")
    try:
        from storage import backup_database

        backup_database("pre-delete")
    except Exception:
        logger.exception("pre_delete_backup_failed id=%s", transcription_id)
    if item.original_audio_path:
        try:
            from storage import move_to_trash

            if not move_to_trash(item.original_audio_path, TRASH_DIR):
                Path(item.original_audio_path).unlink(missing_ok=True)
        except OSError:
            logger.warning("audio_delete_failed path=%s", item.original_audio_path)
    db.query(Task).filter(Task.meeting_id == transcription_id).delete()
    db.delete(item)
    db.commit()


@app.post("/api/transcriptions/{transcription_id}/retry-insights")
async def retry_insights(transcription_id: int, db: Session = Depends(get_db)):
    """Re-run diarization-free AI insights on an existing transcript."""
    item = db.get(Transcription, transcription_id)
    if not item:
        raise HTTPException(404, "Transcription not found")
    text = (item.transcribed_text or "").strip()
    if not text:
        raise HTTPException(422, "No transcript available to analyze")
    language = item.language or "vi"
    try:
        insights = await generate_insights(text, language, item.template or "standard")
    except Exception as exc:
        raise HTTPException(502, f"Insights generation failed: {str(exc)[:200]}")
    _apply_insights(item, insights)
    create_tasks(db, item.id, insights["action_items"])
    item.error_message = None
    if item.status != "completed":
        item.status = "completed"
    db.commit()
    db.refresh(item)
    return serialize(item)


@app.post("/api/transcriptions/{transcription_id}/retry-transcription", status_code=202)
async def retry_transcription(
    transcription_id: int,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
):
    item = db.get(Transcription, transcription_id)
    if not item:
        raise HTTPException(404, "Transcription not found")
    if item.status == "processing" or transcription_id in ACTIVE_JOBS:
        raise HTTPException(409, "Transcription is already processing")
    path = Path(item.original_audio_path) if item.original_audio_path else None
    if (
        not path
        or not path.is_file()
        or path.stat().st_size <= 0
        or get_audio_duration(path) <= 0
    ):
        raise HTTPException(
            422, "No valid audio file available for transcription retry"
        )
    item.status = "processing"
    item.pipeline_stage = "queued"
    item.job_state = "queued"
    item.job_attempts = 0
    item.job_error = None
    item.error_message = None
    item.last_heartbeat = None
    db.commit()
    db.refresh(item)
    wake_worker()
    return serialize(item)


@app.patch("/api/transcriptions/{transcription_id}")
def update_transcription(
    transcription_id: int, payload: dict, db: Session = Depends(get_db)
):
    item = db.get(Transcription, transcription_id)
    if not item:
        raise HTTPException(404, "Transcription not found")
    if "title" in payload:
        item.title = str(payload["title"]).strip()[:500] or None
    if "action_items" in payload:
        if not isinstance(payload["action_items"], list):
            raise HTTPException(422, "action_items must be an array")
        item.action_items = json.dumps(payload["action_items"], ensure_ascii=False)
    if "folder" in payload:
        folder = payload["folder"]
        if folder is not None and not isinstance(folder, str):
            raise HTTPException(422, "folder must be a string or null")
        item.folder = (
            folder.strip() if isinstance(folder, str) and folder.strip() else None
        )
    if "is_shared" in payload:
        if not isinstance(payload["is_shared"], bool):
            raise HTTPException(422, "is_shared must be a boolean")
        item.is_shared = 1 if payload["is_shared"] else 0
    db.commit()
    db.refresh(item)
    return serialize(item)


@app.patch("/api/transcriptions/{transcription_id}/rename-speaker")
def rename_speaker(transcription_id: int, payload: dict, db: Session = Depends(get_db)):
    item = db.get(Transcription, transcription_id)
    if not item:
        raise HTTPException(404, "Transcription not found")
    old_speaker = str(payload.get("old_speaker", "")).strip()
    new_speaker = str(payload.get("new_speaker", "")).strip()
    if not old_speaker or not new_speaker:
        raise HTTPException(422, "old_speaker and new_speaker are required")
    try:
        # 1. Update segments
        segments = json.loads(item.segments or "[]")
        for seg in segments:
            if seg.get("speaker") == old_speaker:
                seg["speaker"] = new_speaker
        item.segments = json.dumps(segments, ensure_ascii=False)

        # 2. Synchronize action items
        try:
            actions = json.loads(item.action_items or "[]")
            for act in actions:
                if isinstance(act, dict) and act.get("owner") == old_speaker:
                    act["owner"] = new_speaker
            item.action_items = json.dumps(actions, ensure_ascii=False)
        except Exception:
            pass

        # 3. Synchronize meeting minute
        try:
            minute = json.loads(item.meeting_minute or "null")
            if isinstance(minute, dict):
                if minute.get("facilitator") == old_speaker:
                    minute["facilitator"] = new_speaker
                if minute.get("scribe") == old_speaker:
                    minute["scribe"] = new_speaker
                if minute.get("approved_by") == old_speaker:
                    minute["approved_by"] = new_speaker
                attendees = minute.get("attendees")
                if isinstance(attendees, list):
                    minute["attendees"] = [
                        new_speaker if x == old_speaker else x for x in attendees
                    ]
                item.meeting_minute = json.dumps(minute, ensure_ascii=False)
        except Exception:
            pass

        # 4. Synchronize tasks in DB
        db.query(Task).filter(
            Task.meeting_id == transcription_id, Task.owner == old_speaker
        ).update({"owner": new_speaker})

        db.commit()
        db.refresh(item)
        return serialize(item)
    except Exception as exc:
        raise HTTPException(500, f"Failed to rename speaker: {exc}")


@app.post("/api/live-sessions")
def create_live_session(payload: dict, db: Session = Depends(get_db)):
    language = payload.get("language", "auto")
    source = payload.get("source", "microphone")
    if language not in {"vi", "en", "auto"} or source not in {"microphone", "system"}:
        raise HTTPException(
            422, "language must be vi/en/auto and source must be microphone/system"
        )
    session_id = uuid.uuid4().hex
    template = payload.get("template", "standard")
    if template not in VALID_TEMPLATES:
        raise HTTPException(
            422, f"template must be one of: {', '.join(sorted(VALID_TEMPLATES))}"
        )
    participants = str(payload.get("participants") or "").strip()
    title = payload.get("title") or "New Recording"
    item = Transcription(
        filename=title,
        title=title,
        language=language,
        status="recording",
        pipeline_stage="recording",
        job_state=None,
        template=template,
        source="live",
        participants=participants or None,
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    live = LiveSession(
        session_id=session_id,
        meeting_id=item.id,
        language=language,
        source=source,
        participants=participants,
        template=template,
        last_sequence=-1,
        total_bytes=0,
        status="created",
        started_at=_now_utc(),
        updated_at=_now_utc(),
    )
    db.add(live)
    db.commit()
    logger.info(
        "session_created session_id=%s meeting_id=%s language=%s",
        session_id,
        item.id,
        language,
    )
    return {
        "session_id": session_id,
        "meeting_id": item.id,
        "status": "created",
        "language": language,
    }


def _live_paths(item_id: int) -> tuple[Path, Path]:
    folder = AUDIO_DIR / str(item_id)
    folder.mkdir(parents=True, exist_ok=True)
    return folder / "recording.webm", folder / "chunks.jsonl"


def _queue_live_finalize(
    db: Session, session: LiveSession, item: Transcription, audio_path: Path
) -> None:
    if session.status in {"finalizing", "completed", "failed"}:
        return
    if not audio_path.is_file() or audio_path.stat().st_size <= 0:
        item.status = "failed"
        item.job_state = "failed"
        item.pipeline_stage = "failed"
        item.error_message = "No audio captured from live session."
        session.status = "failed"
        session.updated_at = _now_utc()
        db.commit()
        return
    item.original_audio_path = str(audio_path)
    item.status = "processing"
    item.pipeline_stage = "queued"
    item.job_state = "queued"
    item.job_attempts = 0
    item.job_error = None
    item.error_message = None
    item.last_heartbeat = None
    item.updated_at = _now_utc()
    session.audio_path = str(audio_path)
    session.status = "finalizing"
    session.updated_at = _now_utc()
    db.commit()
    wake_worker()


@app.websocket("/ws/live/{session_id}")
async def live_transcription(websocket: WebSocket, session_id: str):
    await websocket.accept()
    db = SessionLocal()
    session = db.get(LiveSession, session_id)
    if not session:
        await websocket.send_json(
            {
                "type": "error",
                "code": "SESSION_NOT_FOUND",
                "message": "Live session not found",
                "recoverable": False,
            }
        )
        await websocket.close()
        db.close()
        return
    item = db.get(Transcription, session.meeting_id)
    if not item:
        await websocket.send_json(
            {
                "type": "error",
                "code": "MEETING_NOT_FOUND",
                "message": "Meeting row not found",
                "recoverable": False,
            }
        )
        await websocket.close()
        db.close()
        return
    if session.status in {"finalizing", "completed", "failed"}:
        await websocket.send_json(
            {
                "type": "error",
                "code": "SESSION_CLOSED",
                "message": "Live session already closed",
                "recoverable": False,
            }
        )
        await websocket.close()
        db.close()
        return

    audio_path, manifest_path = _live_paths(item.id)
    session.audio_path = str(audio_path)
    session.status = "recording"
    session.updated_at = _now_utc()
    item.status = "recording"
    item.pipeline_stage = "recording"
    audio_path.touch(exist_ok=True)
    db.commit()
    await websocket.send_json(
        {"type": "ready", "session_id": session_id, "meeting_id": item.id}
    )
    pending_sequence = None
    finalized = False
    try:
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                raise WebSocketDisconnect(code=message.get("code", 1000))
            if message.get("text"):
                try:
                    event = json.loads(message["text"])
                except json.JSONDecodeError:
                    await websocket.send_json(
                        {
                            "type": "error",
                            "code": "INVALID_JSON",
                            "message": "Invalid JSON event",
                            "recoverable": True,
                        }
                    )
                    continue
                etype = event.get("type")
                if etype == "ping":
                    await websocket.send_json({"type": "pong"})
                elif etype == "audio":
                    try:
                        pending_sequence = int(event.get("sequence"))
                    except (TypeError, ValueError):
                        pending_sequence = None
                elif etype == "stop":
                    _queue_live_finalize(db, session, item, audio_path)
                    finalized = True
                    await websocket.send_json(
                        {"type": "status", "status": "finalizing"}
                    )
                    await websocket.send_json(
                        {"type": "finalizing", "meeting_id": item.id}
                    )
                    break
                continue
            data = message.get("bytes")
            if not data:
                continue
            seq = (
                pending_sequence
                if pending_sequence is not None
                else session.last_sequence + 1
            )
            pending_sequence = None
            if seq <= session.last_sequence:
                await websocket.send_json(
                    {"type": "status", "status": "duplicate_chunk", "sequence": seq}
                )
                continue
            if seq > session.last_sequence + 1:
                await websocket.send_json(
                    {
                        "type": "error",
                        "code": "SEQUENCE_GAP",
                        "message": "Chunk sequence gap",
                        "recoverable": True,
                    }
                )
            offset = session.total_bytes or 0
            with audio_path.open("ab") as sink:
                sink.write(data)
            with manifest_path.open("a", encoding="utf-8") as manifest:
                manifest.write(
                    json.dumps({"sequence": seq, "offset": offset, "bytes": len(data)})
                    + "\n"
                )
            session.last_sequence = seq
            session.total_bytes = offset + len(data)
            session.status = "recording"
            session.audio_path = str(audio_path)
            session.updated_at = _now_utc()
            item.original_audio_path = str(audio_path)
            item.status = "recording"
            item.pipeline_stage = "recording"
            item.updated_at = _now_utc()
            db.commit()
            await websocket.send_json(
                {"type": "ack", "sequence": seq, "bytes": len(data)}
            )
    except WebSocketDisconnect:
        logger.warning("live_session_disconnected session_id=%s", session_id)
        if not finalized:
            db.rollback()
            session = db.get(LiveSession, session_id)
            item = db.get(Transcription, session.meeting_id) if session else None
            if session is not None and item is not None:
                _queue_live_finalize(db, session, item, audio_path)
    finally:
        db.close()


def process_web_speech_finalization(
    item_id: int,
    text: str,
    segments_payload: list,
    language: str = "auto",
    participants: str = "",
    template: str = "standard",
) -> None:
    db = SessionLocal()
    item = db.get(Transcription, item_id)
    if not item:
        db.close()
        return
    try:
        resolved_lang = language
        if resolved_lang not in {"vi", "en"}:
            resolved_lang = detect_language(text or "")
            item.language = resolved_lang
            db.commit()

        if (
            segments_payload
            and isinstance(segments_payload, list)
            and len(segments_payload) > 0
        ):
            try:
                segments_payload = asyncio.run(
                    diarize_segments_with_ai(
                        segments_payload, resolved_lang, participants
                    )
                )
            except Exception:
                logger.exception(
                    "Web speech diarization failed for meeting %s", item_id
                )
            item.segments = json.dumps(segments_payload, ensure_ascii=False)
        else:
            item.segments = json.dumps(
                [
                    {
                        "start": 0.0,
                        "end": float(item.duration_seconds or 0),
                        "text": text,
                        "speaker": "Speaker 1",
                    }
                ],
                ensure_ascii=False,
            )

        if text and len(text) >= 10:
            try:
                insights = asyncio.run(generate_insights(text, resolved_lang, template))
                _apply_insights(item, insights)
                create_tasks(db, item.id, insights["action_items"])
            except Exception:
                logger.exception("web_speech_insights_failed meeting_id=%s", item.id)
                item.error_message = "Transcript saved, but insights generation failed."

        item.status = "completed" if text else "failed"
        if not text:
            item.error_message = "No speech detected."
        db.commit()
    except Exception as exc:
        logger.exception(
            "process_web_speech_finalization failed for meeting %s", item_id
        )
        item.status = "failed"
        item.error_message = str(exc)[:1000]
        db.commit()
    finally:
        db.close()


@app.post("/api/web-speech-finalize", status_code=202)
async def finalize_web_speech(
    payload: dict,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
):
    """
    Called by the frontend after a Web Speech API live session ends.
    Instantly saves the initial transcript, returns HTTP 202,
    and runs AI diarization & insights in BackgroundTasks.
    """
    text = str(payload.get("text", "")).strip()
    language = payload.get("language", "auto")
    duration_seconds = int(payload.get("duration_seconds", 0))
    title = str(payload.get("title") or "New Recording")
    participants = str(payload.get("participants", "")).strip()
    template = payload.get("template", "standard")
    source = payload.get("source", "web_speech")
    if language not in {"vi", "en", "auto"}:
        raise HTTPException(422, "language must be vi, en, or auto")
    if template not in VALID_TEMPLATES:
        raise HTTPException(
            422, f"template must be one of: {', '.join(sorted(VALID_TEMPLATES))}"
        )
    segments_payload = payload.get("segments") or []
    initial_segments = (
        json.dumps(segments_payload, ensure_ascii=False)
        if segments_payload
        else json.dumps(
            [
                {
                    "start": 0.0,
                    "end": float(duration_seconds),
                    "text": text,
                    "speaker": "Speaker 1",
                }
            ],
            ensure_ascii=False,
        )
    )

    item = Transcription(
        filename=title,
        title=title,
        language=language,
        status="processing",
        duration_seconds=duration_seconds,
        transcribed_text=text,
        segments=initial_segments,
        template=template,
        source=source if source in {"web_speech", "keyboard"} else "web_speech",
    )
    db.add(item)
    db.commit()
    db.refresh(item)

    background_tasks.add_task(
        process_web_speech_finalization,
        item.id,
        text,
        segments_payload,
        language,
        participants,
        template,
    )
    return serialize(item)


@app.post("/api/transcriptions/{transcription_id}/ask")
async def ask_meeting(
    transcription_id: int, payload: dict, db: Session = Depends(get_db)
):
    """Answer a question grounded in this meeting's transcript."""
    item = db.get(Transcription, transcription_id)
    if not item:
        raise HTTPException(404, "Transcription not found")
    question = str(payload.get("question", "")).strip()
    if not question:
        raise HTTPException(422, "question is required")
    text = (item.transcribed_text or "").strip()
    if not text:
        raise HTTPException(422, "No transcript available for this meeting")
    language = item.language or "vi"
    try:
        answer = await answer_meeting_question(text, question, language)
    except Exception as exc:
        raise HTTPException(502, f"AI answer failed: {str(exc)[:200]}")
    return {"question": question, "answer": answer}


@app.get("/api/tasks")
def get_tasks(
    status: str = "open",
    search: str | None = None,
    meeting_id: int | None = None,
    db: Session = Depends(get_db),
):
    query = db.query(Task)
    if status in {"open", "done"}:
        query = query.filter(Task.status == status)
    if search:
        query = query.filter(Task.task.ilike(f"%{search.strip()}%"))
    if meeting_id is not None:
        query = query.filter(Task.meeting_id == meeting_id)
    return [serialize_task(x) for x in query.order_by(Task.created_at.desc()).all()]


@app.post("/api/tasks")
def add_task(payload: dict, db: Session = Depends(get_db)):
    text = str(payload.get("task", "")).strip()
    if not text:
        raise HTTPException(422, "task is required")
    meeting_id = payload.get("meeting_id")
    if meeting_id is not None:
        if not isinstance(meeting_id, int):
            raise HTTPException(422, "meeting_id must be an integer")
        if db.get(Transcription, meeting_id) is None:
            raise HTTPException(404, "Meeting not found")
    deliverable = (
        str(
            payload.get("deliverable") or payload.get("expected_deliverable") or ""
        ).strip()
        or None
    )
    item = Task(
        meeting_id=meeting_id,
        task=text,
        deliverable=deliverable,
        owner=payload.get("owner"),
        due_date=payload.get("due_date"),
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    return serialize_task(item)


@app.patch("/api/tasks/{task_id}")
def update_task(task_id: int, payload: dict, db: Session = Depends(get_db)):
    item = db.get(Task, task_id)
    if not item:
        raise HTTPException(404, "Task not found")
    if "status" in payload:
        if payload["status"] not in {"open", "done"}:
            raise HTTPException(422, "status must be open or done")
        item.status = payload["status"]
        item.completed_at = (
            datetime.now(timezone.utc) if item.status == "done" else None
        )
    for field in ("task", "deliverable", "owner", "due_date"):
        if field in payload:
            setattr(item, field, payload[field])
    db.commit()
    db.refresh(item)
    return serialize_task(item)


@app.delete("/api/tasks/{task_id}", status_code=204)
def delete_task(task_id: int, db: Session = Depends(get_db)):
    item = db.get(Task, task_id)
    if not item:
        raise HTTPException(404, "Task not found")
    db.delete(item)
    db.commit()
