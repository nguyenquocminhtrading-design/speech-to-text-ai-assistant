"""Data safety helpers: SQLite online backup, legacy migration, trash moves."""

from __future__ import annotations

import datetime as _dt
import logging
import os
import shutil
import sqlite3
from pathlib import Path
from typing import Any

import config

logger = logging.getLogger(__name__)
PROJECT_ROOT = Path(__file__).resolve().parents[1]


def _default_db_path() -> Path:
    return config.database_file_from_url(
        os.getenv("DATABASE_URL") or config.DEFAULT_DATABASE_URL
    )


def _resolve_backup_dir(db_path: Path, backup_dir: Path | None) -> Path:
    if backup_dir is not None:
        return Path(backup_dir)
    if db_path.resolve() == config.DB_PATH.resolve():
        return config.BACKUP_DIR
    return db_path.parent / "backups"


def backup_database(
    reason: str = "manual",
    *,
    db_path: Path | str | None = None,
    backup_dir: Path | str | None = None,
    keep: int = 10,
) -> Path | None:
    """Online-safe SQLite backup using the sqlite3 backup API + integrity check."""
    source = Path(db_path) if db_path else _default_db_path()
    if not source.is_file():
        return None
    dest_dir = _resolve_backup_dir(source, Path(backup_dir) if backup_dir else None)
    dest_dir.mkdir(parents=True, exist_ok=True)
    stamp = _dt.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    dest = dest_dir / f"laxis-{stamp}-{reason}.db"
    with sqlite3.connect(f"file:{source.as_posix()}?mode=ro", uri=True) as src_conn:
        with sqlite3.connect(dest) as dst_conn:
            src_conn.backup(dst_conn)
    with sqlite3.connect(f"file:{dest.as_posix()}?mode=ro", uri=True) as conn:
        integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
    if integrity != "ok":
        dest.unlink(missing_ok=True)
        raise RuntimeError(f"Backup integrity check failed: {integrity}")
    # prune oldest backups in this directory (only our own naming scheme)
    backups = sorted(
        dest_dir.glob("laxis-*-*.db"), key=lambda p: p.stat().st_mtime, reverse=True
    )
    for old in backups[max(1, keep) :]:
        try:
            old.unlink()
        except OSError:
            pass
    logger.info("database_backup_created path=%s reason=%s", dest, reason)
    return dest


def ensure_daily_backup(
    *, db_path: Path | str | None = None, backup_dir: Path | str | None = None
) -> Path | None:
    source = Path(db_path) if db_path else _default_db_path()
    if not source.is_file():
        return None
    dest_dir = _resolve_backup_dir(source, Path(backup_dir) if backup_dir else None)
    if not dest_dir.exists():
        return backup_database("startup", db_path=source, backup_dir=dest_dir)
    cutoff = _dt.datetime.now().timestamp() - 24 * 3600
    for candidate in dest_dir.glob("laxis-*-*.db"):
        try:
            if candidate.stat().st_mtime >= cutoff:
                return None
        except OSError:
            continue
    return backup_database("startup", db_path=source, backup_dir=dest_dir)


def move_to_trash(path: Path | str, trash_dir: Path | str) -> Path | None:
    src = Path(path)
    if not src.is_file():
        return None
    target_dir = Path(trash_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    stamp = _dt.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    dest = target_dir / f"{stamp}-{src.name}"
    try:
        shutil.move(str(src), str(dest))
        return dest
    except OSError:
        logger.exception("move_to_trash_failed path=%s", src)
        return None


def _rows_as_dicts(conn: sqlite3.Connection, table: str) -> list[dict[str, Any]]:
    conn.row_factory = sqlite3.Row
    rows = conn.execute(f'SELECT * FROM "{table}"').fetchall()
    return [dict(r) for r in rows]


def _table_columns(conn: sqlite3.Connection, table: str) -> list[str]:
    return [r[1] for r in conn.execute(f'PRAGMA table_info("{table}")').fetchall()]


def migrate_legacy_data(
    legacy_path: Path | str | None = None,
    target_db_path: Path | str | None = None,
    backup_dir: Path | str | None = None,
) -> dict[str, Any]:
    """Copy rows from legacy backend/database.db into the canonical DB (idempotent)."""
    legacy = (
        Path(legacy_path) if legacy_path else (PROJECT_ROOT / "backend" / "database.db")
    )
    target = Path(target_db_path) if target_db_path else _default_db_path()
    report: dict[str, Any] = {
        "legacy_path": str(legacy),
        "target_path": str(target),
        "migrated_transcriptions": 0,
        "migrated_tasks": 0,
        "skipped_transcriptions": 0,
        "skipped_tasks": 0,
        "backup_legacy": None,
        "backup_target": None,
    }
    if not legacy.is_file() or legacy.resolve() == target.resolve():
        return report
    if not target.is_file():
        return report
    bdir = Path(backup_dir) if backup_dir else _resolve_backup_dir(target, None)
    bdir.mkdir(parents=True, exist_ok=True)
    # Never touch source: back it up first via sqlite backup API
    legacy_backup = bdir / f"legacy-{_dt.datetime.now().strftime('%Y%m%d-%H%M%S')}.db"
    with (
        sqlite3.connect(f"file:{legacy.as_posix()}?mode=ro", uri=True) as s,
        sqlite3.connect(legacy_backup) as d,
    ):
        s.backup(d)
    report["backup_legacy"] = str(legacy_backup)
    report["backup_target"] = str(
        backup_database("pre-migration", db_path=target, backup_dir=bdir) or ""
    )

    src = sqlite3.connect(f"file:{legacy.as_posix()}?mode=ro", uri=True)
    dst = sqlite3.connect(target)
    try:
        src_tables = {
            r[0]
            for r in src.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        dst_tables = {
            r[0]
            for r in dst.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        if "transcriptions" not in src_tables or "transcriptions" not in dst_tables:
            return report
        dst_columns = _table_columns(dst, "transcriptions")
        src_columns = _table_columns(src, "transcriptions")
        common = [c for c in src_columns if c in dst_columns]
        existing_rows = dst.execute(
            "SELECT id, title, created_at FROM transcriptions"
        ).fetchall()
        existing = {
            key for _, title, created in existing_rows for key in [(title, created)]
        }
        existing_ids = {row[0] for row in existing_rows}
        existing_key_to_id = {
            (title, created): rid for rid, title, created in existing_rows
        }
        target_empty = len(existing_ids) == 0
        id_map: dict[int, int] = {}
        for row in _rows_as_dicts(src, "transcriptions"):
            key = (row.get("title"), row.get("created_at"))
            if key in existing and not target_empty:
                if key in existing_key_to_id:
                    id_map[int(row["id"])] = int(existing_key_to_id[key])
                report["skipped_transcriptions"] += 1
                continue
            values = [row.get(c) for c in common]
            if target_empty and "id" in common:
                placeholders = ",".join("?" for _ in common)
                cols_sql = ",".join(f'"{c}"' for c in common)
                dst.execute(
                    f"INSERT INTO transcriptions ({cols_sql}) VALUES ({placeholders})",
                    values,
                )
                id_map[int(row["id"])] = int(row["id"])
            else:
                insert_cols = [c for c in common if c != "id"]
                insert_vals = [row.get(c) for c in insert_cols]
                placeholders = ",".join("?" for _ in insert_cols)
                cols_sql = ",".join(f'"{c}"' for c in insert_cols)
                cur = dst.execute(
                    f"INSERT INTO transcriptions ({cols_sql}) VALUES ({placeholders})",
                    insert_vals,
                )
                id_map[int(row["id"])] = int(cur.lastrowid)
            existing.add(key)
            report["migrated_transcriptions"] += 1

        if "tasks" in src_tables and "tasks" in dst_tables:
            dst_task_cols = _table_columns(dst, "tasks")
            src_task_cols = _table_columns(src, "tasks")
            task_common = [c for c in src_task_cols if c in dst_task_cols]
            existing_tasks = {
                (row[0], row[1])
                for row in dst.execute("SELECT meeting_id, task FROM tasks").fetchall()
            }
            dst_task_ids = {
                row[0] for row in dst.execute("SELECT id FROM tasks").fetchall()
            }
            tasks_empty = len(dst_task_ids) == 0
            for row in _rows_as_dicts(src, "tasks"):
                old_mid = row.get("meeting_id")
                if old_mid is not None and int(old_mid) not in id_map:
                    report["skipped_tasks"] += 1
                    continue
                new_mid = id_map.get(int(old_mid)) if old_mid is not None else None
                key = (new_mid, row.get("task"))
                if key in existing_tasks and not tasks_empty:
                    report["skipped_tasks"] += 1
                    continue
                r = dict(row)
                if old_mid is not None and new_mid is not None:
                    r["meeting_id"] = new_mid
                if not tasks_empty:
                    r.pop("id", None)
                cols = [c for c in task_common if c in r]
                vals = [r.get(c) for c in cols]
                placeholders = ",".join("?" for _ in cols)
                cols_sql = ",".join(f'"{c}"' for c in cols)
                dst.execute(
                    f"INSERT INTO tasks ({cols_sql}) VALUES ({placeholders})", vals
                )
                existing_tasks.add(key)
                report["migrated_tasks"] += 1
        dst.commit()
    finally:
        src.close()
        dst.close()
    logger.info("legacy_migration_result %s", report)
    return report
