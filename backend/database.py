import os
from datetime import datetime, timezone
from sqlalchemy import (
    Column,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    create_engine,
    event,
)
from sqlalchemy.orm import declarative_base, sessionmaker

from config import DEFAULT_DATABASE_URL

DATABASE_URL = os.getenv("DATABASE_URL", DEFAULT_DATABASE_URL)
engine_kwargs = {"pool_pre_ping": True}
if DATABASE_URL.startswith("sqlite"):
    engine_kwargs["connect_args"] = {"check_same_thread": False}

engine = create_engine(DATABASE_URL, **engine_kwargs)

if DATABASE_URL.startswith("sqlite"):

    @event.listens_for(engine, "connect")
    def set_sqlite_pragma(dbapi_connection, connection_record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA busy_timeout=5000")
        cursor.execute("PRAGMA synchronous=NORMAL")
        cursor.close()


SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()


class Transcription(Base):
    __tablename__ = "transcriptions"
    id = Column(Integer, primary_key=True, index=True)
    filename = Column(String(255), index=True, nullable=True)
    language = Column(String(2), nullable=False, default="vi", index=True)
    title = Column(String(500), nullable=True)
    original_audio_path = Column(String(1024), nullable=True)
    transcribed_text = Column(Text, nullable=True)
    summary = Column(Text, nullable=True)
    key_points = Column(Text, nullable=True)
    decisions = Column(Text, nullable=True)
    action_items = Column(Text, nullable=True)
    topics = Column(Text, nullable=True)
    sentiment = Column(String(50), nullable=True)
    next_meeting_agenda = Column(Text, nullable=True)
    meeting_minute = Column(Text, nullable=True)
    segments = Column(Text, nullable=True)
    error_message = Column(Text, nullable=True)
    created_at = Column(
        DateTime, default=lambda: datetime.now(timezone.utc), index=True
    )
    updated_at = Column(
        DateTime,
        default=lambda: datetime.now(timezone.utc),
        onupdate=lambda: datetime.now(timezone.utc),
    )
    status = Column(String(32), default="uploaded", index=True)
    duration_seconds = Column(Integer, nullable=True)
    folder = Column(String(255), nullable=True, index=True)
    is_shared = Column(Integer, nullable=False, default=0)
    source = Column(String(32), nullable=True)
    template = Column(String(32), nullable=True)
    pipeline_stage = Column(String(32), nullable=True)
    job_state = Column(String(16), nullable=True, index=True)
    job_attempts = Column(Integer, nullable=False, default=0, server_default="0")
    job_error = Column(Text, nullable=True)
    participants = Column(Text, nullable=True)
    last_heartbeat = Column(DateTime, nullable=True)
    provider_used = Column(String(64), nullable=True)
    device_used = Column(String(64), nullable=True)


class LiveSession(Base):
    __tablename__ = "live_sessions"
    session_id = Column(String(64), primary_key=True)
    meeting_id = Column(
        Integer, ForeignKey("transcriptions.id"), nullable=False, index=True
    )
    language = Column(String(8), nullable=True)
    source = Column(String(32), nullable=True)
    participants = Column(Text, nullable=True)
    template = Column(String(32), nullable=True)
    started_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    last_sequence = Column(Integer, nullable=False, default=-1)
    audio_path = Column(String(1024), nullable=True)
    total_bytes = Column(Integer, nullable=False, default=0)
    status = Column(String(32), nullable=False, default="created", index=True)
    updated_at = Column(
        DateTime,
        default=lambda: datetime.now(timezone.utc),
        onupdate=lambda: datetime.now(timezone.utc),
    )


class Task(Base):
    __tablename__ = "tasks"
    id = Column(Integer, primary_key=True, index=True)
    meeting_id = Column(
        Integer, ForeignKey("transcriptions.id"), nullable=True, index=True
    )
    task = Column(Text, nullable=False)
    deliverable = Column(Text, nullable=True)
    owner = Column(String(255), nullable=True)
    due_date = Column(String(64), nullable=True)
    status = Column(String(16), default="open", index=True)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    completed_at = Column(DateTime, nullable=True)


Base.metadata.create_all(bind=engine)

# Lightweight dev migration for SQLite database.
if DATABASE_URL.startswith("sqlite"):
    from sqlalchemy import text

    with engine.begin() as connection:
        # Check transcriptions columns
        columns = {
            row[1]
            for row in connection.execute(text("PRAGMA table_info(transcriptions)"))
        }
        for name, definition in {
            "language": "VARCHAR(2) DEFAULT 'vi'",
            "error_message": "TEXT",
            "updated_at": "DATETIME",
            "key_points": "TEXT",
            "decisions": "TEXT",
            "duration_seconds": "INTEGER",
            "segments": "TEXT",
            "original_audio_path": "VARCHAR(1024)",
            "title": "VARCHAR(500)",
            "summary": "TEXT",
            "action_items": "TEXT",
            "topics": "TEXT",
            "sentiment": "VARCHAR(50)",
            "next_meeting_agenda": "TEXT",
            "meeting_minute": "TEXT",
            "folder": "VARCHAR(255)",
            "is_shared": "INTEGER DEFAULT 0",
            "source": "VARCHAR(32)",
            "template": "VARCHAR(32)",
            "pipeline_stage": "VARCHAR(32)",
            "job_state": "VARCHAR(16)",
            "job_attempts": "INTEGER DEFAULT 0",
            "job_error": "TEXT",
            "participants": "TEXT",
            "last_heartbeat": "DATETIME",
            "provider_used": "VARCHAR(64)",
            "device_used": "VARCHAR(64)",
        }.items():
            if name not in columns:
                connection.execute(
                    text(f"ALTER TABLE transcriptions ADD COLUMN {name} {definition}")
                )

        # Check tasks columns
        task_columns = {
            row[1] for row in connection.execute(text("PRAGMA table_info(tasks)"))
        }
        if "deliverable" not in task_columns:
            connection.execute(text("ALTER TABLE tasks ADD COLUMN deliverable TEXT"))


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
