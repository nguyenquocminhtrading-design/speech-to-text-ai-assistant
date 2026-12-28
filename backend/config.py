"""Canonical data directory configuration (single source of truth for DB/audio/models/backups)."""

from __future__ import annotations

import os
from pathlib import Path


def _resolve_data_dir() -> Path:
    raw = os.getenv("LAXIS_DATA_DIR")
    if raw:
        return Path(raw).expanduser().resolve()
    if os.name == "nt":
        base = os.getenv("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return (Path(base) / "LaxisAssistant").resolve()
    return (Path.home() / ".laxis-assistant").resolve()


DATA_DIR = _resolve_data_dir()
AUDIO_DIR = DATA_DIR / "audio"
BACKUP_DIR = DATA_DIR / "backups"
MODELS_DIR = DATA_DIR / "models"
LOGS_DIR = DATA_DIR / "logs"
TRASH_DIR = DATA_DIR / "trash"
DB_PATH = DATA_DIR / "database.db"


def sqlite_url(path: Path) -> str:
    return "sqlite:///" + path.as_posix()


DEFAULT_DATABASE_URL = sqlite_url(DB_PATH)


def ensure_dirs() -> None:
    for directory in (DATA_DIR, AUDIO_DIR, BACKUP_DIR, MODELS_DIR, LOGS_DIR, TRASH_DIR):
        directory.mkdir(parents=True, exist_ok=True)


def database_file_from_url(url: str | None = None) -> Path:
    raw = url or os.getenv("DATABASE_URL") or DEFAULT_DATABASE_URL
    if raw.startswith("sqlite:///"):
        value = raw[len("sqlite:///") :]
        # sqlite:////abs/path on POSIX or sqlite:///C:/path on Windows
        p = Path(value)
        if os.name == "nt" and len(value) >= 3 and value[1] == ":" and value[2] == "/":
            p = Path(value)
        return p.expanduser().resolve()
    raise ValueError(f"Unsupported non-sqlite DATABASE_URL: {raw}")
