# Xác minh Phase 4 — DATA_DIR chuẩn, migrate 15 record, backup, export record — 2026-12-28

- **Người thực hiện:** DeepSeek V4.1 Flash (OpenCode)
- **Phạm vi:** Phase 4 Rev 2
- **An toàn dữ liệu:** Không chạm DB/audio thật/`.env`; test dùng temp DB/audio; `backend/database.db` vẫn mtime 25/11/2026, `.env` 13/10/2026.

## Thay đổi

- **`backend/config.py` (mới):** nguồn đường dẫn duy nhất:
  - `DATA_DIR` = env `LAXIS_DATA_DIR` > `%LOCALAPPDATA%\LaxisAssistant` (Windows) > `~/.laxis-assistant`.
  - `AUDIO_DIR`, `BACKUP_DIR`, `MODELS_DIR`, `LOGS_DIR`, `TRASH_DIR`, `DB_PATH`, `DEFAULT_DATABASE_URL`, `ensure_dirs()`, `database_file_from_url()`.
- **`backend/database.py`:** `DATABASE_URL` mặc định lấy `DEFAULT_DATABASE_URL` (canonical DATA_DIR) thay vì `sqlite:///./database.db`; `job_attempts` thêm `server_default="0"` để migrate row cũ không lỗi NOT NULL.
- **`backend/storage.py` (mới):**
  - `backup_database(reason, db_path, backup_dir, keep=10)`: `sqlite3.Connection.backup()` (an toàn WAL) + `PRAGMA integrity_check` + prune giữ 10 bản; tự chọn backup dir canonical hoặc cạnh DB temp.
  - `ensure_daily_backup()`: tạo backup nếu chưa có bản nào trong 24h.
  - `migrate_legacy_data(legacy_path, target_db_path, backup_dir)`: backup source `backend/database.db` trước, backup target `pre-migration`, copy rows `transcriptions` (giữ id khi target rỗng), map `tasks` theo meeting id; idempotent (lần 2 skip toàn bộ, không nhân đôi task).
  - `move_to_trash(path, trash_dir)`: chuyển file vào trash thay vì xóa cứng.
- **`backend/main.py`:**
  - `AUDIO_DIR` lấy từ `AUDIO_STORAGE_PATH` hoặc `config.AUDIO_DIR`; `TRASH_DIR = AUDIO_DIR/_trash`.
  - `lifespan` gọi `storage_prep()`: chỉ chạy migration/backup khi `DATABASE_URL` trỏ đúng canonical `DATA_DIR/database.db` (test/override không bị ảnh hưởng); migrate legacy 15 record + backup hằng ngày + integrity check.
  - `GET /api/transcriptions/{id}/export`: ZIP gồm `audio.<ext>`, `transcript.json`, `transcript.txt`, `report.md`, `minute.docx`, `tasks.json`.
  - `DELETE /api/transcriptions/{id}`: backup DB `pre-delete` trước, chuyển audio vào `_trash` thay vì xóa; `attach_audio`: audio cũ chuyển trash, set queue job để transcribe lại.
  - `upload` row tạo với `job_state=queued`; `_schedule_transcription` dùng worker Phase 2.
- **`launcher.py`:** set thêm `LAXIS_DATA_DIR = %LOCALAPPDATA%\LaxisAssistant` (cùng DB/audio path) để dev/launcher dùng chung canonical dir.
- **`frontend_v2/src/components/MeetingDetail.js`:** thêm link/button `Xuất record (.zip)` trỏ endpoint export.
- **`.gitignore`:** thêm `backend/data/models/`, `backups/`, `reports/codex-*.log`.

## Tests mới — `backend/tests/test_storage.py`

- `test_backup_database_creates_verified_copy`: backup + integrity ok + dữ liệu nguyên vẹn.
- `test_migrate_legacy_copies_all_15_records_and_is_idempotent`: copy thật `backend/database.db` sang temp → migrate sang DB schema mới → **15 transcriptions, 22 tasks, id 15 giữ status processing + transcribed_text 8445 ký tự**; chạy lần 2 → `migrated_transcriptions=0`, `skipped=15`, `migrated_tasks=0`, `skipped_tasks=22`, counts không đổi.
- `test_export_record_zip_contains_audio_transcript_report_tasks`: ZIP chứa đủ `audio.wav`, `transcript.json`, `transcript.txt`, `report.md`, `minute.docx`, `tasks.json`.

## Command + kết quả

```text
python -m pytest backend/tests -q
20 passed, 1 warning in 11.95s

python -m py_compile backend/config.py backend/storage.py backend/main.py backend/database.py backend/stt_providers.py backend/stt_service.py
PYCOMPILE_EXIT=0
```

- Đã fix lỗi test phát hiện: migration lần 2 từng nhân đôi tasks (do `id_map` rỗng khi skip transcriptions) → đã map id theo `(title, created_at)` và bỏ qua task không map được; `job_attempts` NOT NULL khi copy row cũ → thêm `server_default="0"`.
- Đã fix `storage_prep()` không gọi `config.ensure_dirs()` trước khi xác nhận canonical (tránh tạo thư mục LocalAppData khi test); đã dọn các thư mục rỗng test lỡ tạo.

## Acceptance Phase 4

| Hạng mục | Kết quả | Bằng chứng |
|---|---|---|
| Một DATA_DIR chuẩn, dev/launcher thống nhất | PASS (code) | `config.py`, `database.py`, `main.py`, `launcher.py` |
| Migrate 15 record + 22 task, idempotent, có backup | PASS | test migrate (15/22, id15 preserved, lần 2 skip) |
| Backup SQLite online + integrity check, giữ 10 bản | PASS | test backup; `backup_database` |
| Export ZIP record hoàn chỉnh | PASS | test export ZIP |
| Xóa mềm audio vào trash + backup pre-delete | PASS (code, chưa test riêng endpoint delete) | `delete_transcription`, `attach_audio` |
| UI nút tải record ZIP | PASS (code + lint no-undef) | `MeetingDetail.js` |
| Chạy migration thật lên `%LOCALAPPDATA%` & launcher | CHƯA CHẠY (để tránh tạo dữ liệu thật ngoài workspace; sẽ xảy ra tự động lần đầu khởi động backend/launcher canonical) | — |

## Residual

- Chưa chạy app thật bằng launcher để xác nhận migrate tự động lên `%LOCALAPPDATA%\LaxisAssistant` (logic đã test bằng DB copy).
- Chưa test `DELETE` và `attach_audio` endpoints (mới code + compile).
- `README.md` chưa cập nhật đầy đủ kiến trúc mới (làm ở Phase 5).
- `.env.example` chưa cập nhật do host chặn edit `.env*`.
