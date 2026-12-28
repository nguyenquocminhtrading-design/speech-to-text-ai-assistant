# Xác minh Phase 6B — Node.js backend (Fastify + TypeScript strict + Drizzle/better-sqlite3)

- **Ngày:** 2026-12-28
- **Người thực hiện:** Hub implementer (subagent) — DeepSeek V4.1 Flash
- **Mục đích:** Xác minh Phase 6B (Rev 2) trong `SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md`: tạo `server/` Node.js backend có API parity với `backend/main.py`, job worker bền, storage/backup/migrate, STT provider chain, insights/diarization/minute-docx/export, live WebSocket.
- **Phạm vi:** Chỉ tạo/ sửa trong `server/` và tạo báo cáo này. **Không** sửa `backend/`, `frontend_v2/`, `launcher.py`, `desktop/`, DB thật (`backend/database.db`), `.env`; **không** commit/push.
- **Trạng thái:** PASS các kiểm tra bắt buộc (typecheck, 49 Vitest tests, build, smoke chạy server thật với thư mục dữ liệu tạm). Một số hạng mục E2E/dependency ngoài (frontend thật, `stt-worker` Phase 6C, Groq thật) CHƯA CHẠY — ghi ở phần Residual.

---

## 1. Kết quả tổng hợp

| Hạng mục | Kết quả | Bằng chứng |
|---|---|---|
| `server/` structure (Fastify, TS strict, Zod, Drizzle, better-sqlite3, WebSocket, docx, dotenv, Vitest) | PASS | `server/package.json`, `server/tsconfig.json`, `server/vitest.config.ts`, `server/src/**` |
| `npm run typecheck` (`tsc --noEmit`, strict + `noUncheckedIndexedAccess`) | PASS — 0 error | command output §4 |
| `npm test` (Vitest, không gọi mạng/Groq thật, temp DB/audio) | PASS — 7 files / 49 tests | command output §4; chi tiết §3 |
| `npm run build` (`tsc` → `dist/`) | PASS — 0 error | command output §4 |
| Smoke chạy `node dist/index.js` thật (temp `LAXIS_DATA_DIR`, `LAXIS_LOCAL_TOKEN`) | PASS | output §4.2: `/health` ok, 401 khi thiếu token, migrate 15 record id 15 preserved, usage 31/300, token bảo vệ `/api/*`; `backend/database.db` hash/mtime không đổi |
| API parity routes (health, transcriptions CRUD/audio/actions/export/tasks/folders/usage/web-speech/live/maintenance) | PASS (contract tests) | `server/src/routes/*.ts`, `server/test/api-parity.test.ts` (18 tests), `test/export.test.ts`, `test/live-ws.test.ts` |
| Upload MIME normalize (`audio/webm;codecs=opus`, `audio/mp3`→mpeg, extension fallback), ffprobe validation, 202/enqueue | PASS | `server/src/services/audio-types.ts:15`, `server/src/lib/upload.ts`, `test/api-parity.test.ts` |
| Durable job worker: claim atomic transaction, heartbeat, watchdog, retry, startup recovery, legacy recovery giữ segments | PASS | `server/src/services/jobs.ts:139,223,349,469`; `test/jobs-recovery.test.ts` (8 tests) |
| STT chain: Groq (fetch multipart, retry/Retry-After/model fallback) + LocalWorkerClient (`/health`, `/transcribe`), per-chunk checkpoint | PASS (mock/local fake; chưa gọi Groq thật / worker 6C thật) | `server/src/services/stt/groq.ts:62`, `localWorkerClient.ts:16`, `transcribe.ts:145`, `index.ts:81`; `test/stt-providers.test.ts` (9 tests), `test/audio-checkpoint.test.ts` (2 tests) |
| Audio ffmpeg/ffprobe: duration, mono 16k mp3 32k, split re-encode offset thực, checkpoint retry | PASS | `server/src/services/audio.ts:51`, `test/audio-checkpoint.test.ts` |
| Insights (map-reduce >7500 chars, model fallback chain, robust JSON, normalize, task dedupe), diarization, ask | PASS (normal + failure paths; map-reduce path chỉ port code) | `server/src/services/insights.ts:348,524,631,737`, `test/api-parity.test.ts`, `test/jobs-recovery.test.ts` |
| minute.docx bằng package `docx` (tables/headings tương đương `report_docx.py`) | PASS (format đơn giản hơn) | `server/src/services/minute-docx.ts:132`, `test/api-parity.test.ts`, `test/export.test.ts` (kiểm tra `word/document.xml` có headings) |
| Export ZIP (`audio.<ext>`, `transcript.json`, `transcript.txt`, `report.md`, `minute.docx` nếu có, `tasks.json`) | PASS | `server/src/services/export.ts:58`, `test/export.test.ts` (3 tests) |
| Storage: DATA_DIR env, subdirs, DB override, backup `.backup()` + integrity + keep N + daily, trash, migrate legacy idempotent | PASS | `server/src/services/storage.ts:123,180,196,218`, `server/src/db/migrate.ts:197`; `test/migrate.test.ts` (3 tests: 15 record/22 task, id 15 preserved, lần 2 skip 15/22) |
| Delete record: backup pre-delete + audio vào `_trash`; attach audio trash file cũ | PASS | `server/src/routes/transcriptions.ts:187`, `routes/audio.ts:36`, `test/api-parity.test.ts` |
| Live WebSocket protocol (ready, audio seq + binary, duplicate, gap recoverable, ack, stop → finalizing → worker completed, disconnect finalize/failed) | PASS | `server/src/routes/live.ts:116,184`, `test/live-ws.test.ts` (6 tests) |
| Security local: bind 127.0.0.1, CORS allow-list, token `x-laxis-token` cho `/api/*` (health mở), Zod validate, không log key, max upload, MIME/ffprobe | PASS | `server/src/config.ts:140`, `server/src/lib/auth.ts:25`, `server/src/lib/logger.ts`, `test/api-parity.test.ts` (token/CORS/size/MIME/invalid bytes) |
| `.env.example` | BLOCKED (host từ chối ghi file `.env*`) | Đã ghi đầy đủ biến môi trường trong `server/README.md` + `server/src/config.ts` |
| E2E Node + frontend 6A (record 30s fake mic), real `stt-worker` 6C, restart Node giữa transcribe thật, p95/memory benchmark | CHƯA CHẠY (residual) | Xem §6 |

---

## 2. Files tạo mới

Chỉ trong `server/` (không sửa file ngoài `server/` + `reports/verification-phase6b.md`):

**Config / entry:**
- `server/package.json`, `server/package-lock.json`, `server/tsconfig.json`, `server/vitest.config.ts`, `server/README.md`

**Source (`server/src/`):**
- `index.ts`, `app.ts`, `config.ts`, `constants.ts`, `context.ts`, `types.ts`
- `lib/`: `audio-validation.ts`, `auth.ts`, `errors.ts`, `http.ts`, `logger.ts`, `upload.ts`
- `db/`: `schema.ts` (Drizzle: transcriptions, tasks, live_sessions, transcription_chunks, schema_migrations), `migrate.ts` (idempotent, backfill cột legacy + index sau backfill), `client.ts`
- `schemas/requests.ts` (Zod query/body/form)
- `services/`:
  - `audio.ts`, `audio-types.ts`, `serialize.ts`, `storage.ts`, `jobs.ts`, `records.ts`
  - `llm.ts`, `json.ts`, `language.ts`, `insights.ts` (prompts + map-reduce + diarization + ask)
  - `minute-docx.ts`, `export.ts`
  - `stt/`: `index.ts`, `groq.ts`, `localWorkerClient.ts`, `transcribe.ts`
- `routes/`: `health.ts`, `transcriptions.ts`, `transcription-actions.ts`, `audio.ts`, `export.ts`, `tasks.ts`, `misc.ts`, `web-speech.ts`, `live.ts`, `maintenance.ts`

**Tests (`server/test/`):** `helpers.ts`, `api-parity.test.ts`, `live-ws.test.ts`, `jobs-recovery.test.ts`, `migrate.test.ts`, `export.test.ts`, `audio-checkpoint.test.ts`, `stt-providers.test.ts`

**Dependencies đã cài (npm, pin trong `package.json` + lock):**
`fastify@5.12.10`, `@fastify/cors@11.4.3`, `@fastify/multipart@10.1.10`, `@fastify/websocket@11.3.8`, `zod@4.6.7`, `drizzle-orm@0.45.4`, `better-sqlite3@13.2.0`, `ws@8.23.4`, `docx@9.21.0`, `adm-zip@0.5.18`, `dotenv@18.0.10`; dev: `typescript@6.0.3`, `tsx@4.23.16`, `vitest@5.1.2`, `@types/node@26.6.12`, `@types/better-sqlite3@9.6.0`, `@types/adm-zip@0.5.5`, `@types/ws@8.18.2`.

---

## 3. API routes đã có (parity với `backend/main.py` + frontend 6A)

| Route | File:line | Ghi chú |
|---|---|---|
| `GET /health` | `src/routes/health.ts:6` | shape `{status, stt_configured, data_dir_writable, stt:{order, groq_configured, groq_models, gpu:{...}, local_whisper, local_zipformer, local_worker}}`; gọi worker `/health` nếu có; không lộ secret |
| `POST /api/transcriptions` (202) | `src/routes/transcriptions.ts:26` | multipart stream, MIME normalize (`audio/webm;codecs=opus`, `audio/mp3`→`audio/mpeg`, extension fallback), max upload, ffprobe, lưu `AUDIO_DIR`, enqueue job |
| `GET /api/transcriptions` | `src/routes/transcriptions.ts:86` | `limit/offset/search/status/language/folder/shared`, serialize snake_case y như Python |
| `GET/PATCH/DELETE /api/transcriptions/:id` | `src/routes/transcriptions.ts:125,136,187` | DELETE 204, backup `pre-delete`, audio → `_trash`, xóa tasks/live_sessions |
| `GET/POST /api/transcriptions/:id/audio` | `src/routes/audio.ts:15,36` | POST validate + trash audio cũ + queue job |
| `PATCH /api/transcriptions/:id/rename-speaker` | `src/routes/transcription-actions.ts:26` | cập nhật segments, action_items, meeting_minute, tasks.owner |
| `POST /api/transcriptions/:id/retry-insights` | `src/routes/transcription-actions.ts:105` | 404/422/502/200 |
| `POST /api/transcriptions/:id/retry-transcription` (202) | `src/routes/transcription-actions.ts:142` | 404/409/422/202, reset attempts/heartbeat, enqueue |
| `POST /api/transcriptions/:id/ask` | `src/routes/transcription-actions.ts:195` | `{question, answer}`, 404/422/502 |
| `GET /api/transcriptions/:id/minute.docx` | `src/routes/transcription-actions.ts:218` | DOCX MIME + `Content-Disposition`, 404/422 |
| `GET /api/transcriptions/:id/export` | `src/routes/export.ts:11` | ZIP qua `adm-zip`, 404 |
| `GET /api/folders` | `src/routes/misc.ts:5` | `{folder, count}` sort count desc |
| `GET /api/usage` | `src/routes/misc.ts:18` | `{minutes_used, minutes_limit: 300}` (snake_case) |
| `GET/POST /api/tasks`, `PATCH/DELETE /api/tasks/:id` | `src/routes/tasks.ts:13,35,78,116` | validate, toggle `done` + `completed_at`, 204 |
| `POST /api/web-speech-finalize` (202) | `src/routes/web-speech.ts:18` | lưu row + schedule queue nội bộ (không dùng BackgroundTasks) |
| `POST /api/live-sessions` | `src/routes/live.ts:116` | tạo transcription `recording` + row `live_sessions`, trả `{session_id, meeting_id, status, language}` |
| `WS /ws/live/:session_id` | `src/routes/live.ts:184` | ready; `{"type":"audio","sequence":n}` + binary; duplicate → `status:duplicate_chunk`; gap → error `SEQUENCE_GAP` recoverable; append `recording.webm` + `chunks.jsonl`; ack; stop → `status:finalizing` + `finalizing` + queue job; disconnect → finalize hoặc failed rõ ràng |
| `POST /api/maintenance/recover`, `POST /api/maintenance/backup` | `src/routes/maintenance.ts:9,15` | recovery thủ công; backup SQLite |

**Error format:** `{ "detail": "..." }` (khớp `frontend_v2/src/lib/api.ts` parse `detail`). Mã lỗi: 401 token, 404, 409 đang processing, 413 upload quá lớn, 415 MIME/extension, 422 invalid/validation/ffprobe, 502 LLM fail.

---

## 4. Command + output thật

### 4.1. Typecheck / test / build

```text
> cd "C:\Users\Acer\Desktop\My carrer\speech to text\server"
> npm run typecheck
> tsc -p tsconfig.json --noEmit
(exit 0, 0 error)

> npm test
> vitest run

 RUN  v5.1.2 C:/Users/Acer/Desktop/My carrer/speech to text/server

 Test Files  7 passed (7)
      Tests  49 passed (49)
   Start at  19:29:43
   Duration  7.03s (tests 61%, import 37%, transform 2%)

> npm run build
> tsc -p tsconfig.json
(exit 0, 0 error)
```

Phân bổ tests:
- `test/api-parity.test.ts` — 18 tests: health shape/no secret; upload webm/opus WAV thật (sinh bằng `ffmpeg -f lavfi -i sine=... -c:a pcm_s16le`) → 202 → `worker.tick()` → completed, duration>0, audio file tồn tại + audio endpoint; `audio/mp3` không 415 + extension fallback; MIME/extension sai 415; bytes rác 422 + không rò file; language/template 422; upload 413 + cleanup; retry-transcription 404/422/409/202 + tick completed; PATCH + validate; list filters/folders/usage (loại record tháng cũ); rename-speaker; retry-insights/ask 502; minute.docx; tasks CRUD; export ZIP; web-speech-finalize (kể cả empty text → failed "No speech detected."); attach audio + `_trash`; DELETE + `_trash` + backup `pre-delete`; maintenance recover/backup; token `x-laxis-token` + CORS preflight.
- `test/live-ws.test.ts` — 6 tests: tạo session row, ready, seq0/seq1 + binary, duplicate_chunk không ghi thêm, ack, manifest `chunks.jsonl`, ping/pong, INVALID_JSON recoverable, stop → `status:finalizing` → `finalizing` → row queued → tick completed; `SEQUENCE_GAP` recoverable + ack; disconnect bất ngờ → finalize từ audio đã lưu → tick completed; disconnect không audio → failed `"No audio captured from live session."`; SESSION_NOT_FOUND / SESSION_CLOSED; validate language/source + WS token (query `?token=`).
- `test/jobs-recovery.test.ts` — 8 tests: startup recovery (`recording` có/không audio, `uploaded`, `processing` có audio, `running` mồ côi được requeue, `queued`, không audio/transcript → failed); legacy transcript recovery giữ nguyên `segments` gốc, tạo tasks; legacy insights fail → completed + `error_message` giữ segments; queued missing audio → failed `"Audio file is missing."`; watchdog stale running requeue (attempts 1→2, completed) / exhausted 3 → failed `"Processing timed out repeatedly."` / fresh running giữ nguyên; STT fail → failed giữ audio → retry thành công; insights fail → vẫn completed + `error_message`; fallback provider chain (groq fail → local_worker thành công, provider/device lưu đúng).
- `test/migrate.test.ts` — 3 tests: mở bản copy `backend/database.db` → 15 transcriptions, 22 tasks, id 15 status `processing`, text length 8445, cột mới có mặt; migrate copy → target: 15/22, id 15 preserved, `job_attempts=0`, lần 2 `migrated=0/skipped=15/22`, idempotent; hash + mtime `backend/database.db` gốc không đổi; backup `.backup()` integrity `ok`, keep 2 (tạo 3 → còn 2, không có sidecar `-wal/-shm`), `ensureDailyBackup` no-op khi có bản recent và tạo `-startup.db` khi thư mục trống.
- `test/export.test.ts` — 3 tests: ZIP đủ 6 entry, JSON/report/tasks/minute XML headings (`MEETING MINUTES`, `Meeting Overview`, `Action Items Tracker`, `Next Steps`), audio bytes khớp; record không minute/audio bỏ entry tương ứng; 404 export; 422 minute.docx khi thiếu minute.
- `test/audio-checkpoint.test.ts` — 2 tests: ffmpeg compress mono 16k mp3 32k + split 3s thành ≥3 chunks với offset cộng dồn theo duration thực + `processForTranscription` 1 chunk; checkpoint 2 chunks: chunk 1 fail → chunk 0 đã lưu DB; retry chỉ gọi lại chunk 1, offset segments cộng đúng (0.5→1.2, 5.2→5.8), provider/device unique `groq,local_worker`/`cloud,cpu`, xóa checkpoint sau thành công.
- `test/stt-providers.test.ts` — 9 tests: Groq multipart request (URL, Bearer header, các field form, parse segments/text/language); 404 model → thử model kế; 429 `Retry-After` + backoff (sleep mock); 401 dừng ngay không retry; 503 hết model/retry → `SttProviderError` không lộ key; thiếu key → unavailable; LocalWorkerClient với HTTP server localhost thật: `/health`, body `/transcribe` đúng `{audioPath, language, prompt, vocabularyHint}`, parse response; worker không chạy → unavailable/unreachable; `parseJsonRobustly` fences/prose/trailing comma/truncated.

### 4.2. Smoke chạy server build thật (temp data dir, token bật)

Lệnh: `node dist/index.js` (sau fix backup sidecar) với `LAXIS_DATA_DIR=<temp>\data`, `PORT=18081`, `HOST=127.0.0.1`, `GROQ_API_KEY=dummy-smoke-key-not-real`, `GROQ_BASE_URL=https://api.groq.com/openai/v1`, `LAXIS_LOCAL_TOKEN=smoke-token-123`.

```text
HEALTH_STATUS=ok STT_CONFIGURED=True WRITABLE=True ORDER=groq,local_worker HOST=False ZIP=False
UNAUTH_STATUS=401
LIST_COUNT=15 HAS_ID15=15 STATUS15=processing TEXT_LEN15=8445
FOLDERS_COUNT=0
USAGE_MIN=31/300
BACKUPS=laxis-20261228-193059-675-pre-migration.db,legacy-20261228-193059.db
SECRET_IN_LOGS=0
LEGACY_DB_UNCHANGED=True
```

- Server canonical logic chạy trên DATA_DIR tạm: migrate legacy 15 record/22 task (id 15 `processing`, text 8445 ký tự), backup pre-migration + legacy backup, không tạo backup daily vì vừa có backup; `backend/database.db` hash SHA-256 + mtime không đổi.
- Quét log stdout/stderr bằng `Select-String dummy-smoke-key-not-real|smoke-token-123` → `SECRET_IN_LOGS=0`; request `/api/transcriptions` thiếu token → 401; có token → 200.
- Smoke lần đầu (trước fix) đã phát hiện backup sidecar `-wal/-shm` cạnh file backup; đã fix cleanup sau `PRAGMA integrity_check` + test assert sidecar rỗng; output trên là lần chạy lại sau fix (BACKUPS chỉ còn `.db`).

### 4.3. Lịch sử lỗi phát hiện & sửa trong quá trình test

1. `initSchema` tạo index `job_state` trước khi backfill cột legacy → lỗi `no such column: job_state` khi mở bản copy DB Python. Fix: tách `INDEXES_SQL` chạy sau `ensureColumns` (`server/src/db/migrate.ts:197`).
2. `Content-Disposition` chứa ký tự Unicode từ title tiếng Việt → Node ném `ERR_INVALID_CHAR` (500 cho export/minute). Fix: `safeFileTitle` chỉ giữ ASCII `[A-Za-z0-9]` + fallback id (`server/src/services/export.ts`).
3. Backup SQLite kế thừa WAL mode → mở readonly để integrity check sinh file `-wal/-shm` cạnh backup. Fix: xóa sidecar sau khi đóng connection check, thêm assert test.
4. `web-speech` final update truyền `undefined` vào Drizzle `.set` → tách nhánh completed/failed rõ ràng.

---

## 5. An toàn dữ liệu / phạm vi

- Không commit/push (không chạy `git commit`/`git push`).
- Không sửa `backend/`, `frontend_v2/`, `launcher.py`, `desktop/`, `backend/database.db`, `.env`.
- Test dùng thư mục tạm (`os.tmpdir()`), được dọn sau mỗi test; smoke dùng temp dir ngoài workspace.
- Không gọi mạng/Groq thật trong test: Groq fetch được mock; LocalWorker dùng HTTP server localhost tạm; app tests inject fake `ChatClient` + fake `SttProvider`.
- `backend/database.db` được xác minh SHA-256 + mtime không đổi (test migrate + smoke `LEGACY_DB_UNCHANGED=True`).
- Rollback: xóa thư mục `server/` (và `server/dist/`, `server/node_modules/` nếu muốn) + xóa `reports/verification-phase6b.md`; không có thay đổi nào ngoài hai vị trí này. Chưa có commit nên không cần `git revert`.

---

## 6. Gaps / Residual (chưa làm hoặc chưa test thật)

1. **E2E Node + frontend 6A chưa chạy**: chưa record 30s fake mic trên browser/Next dev trỏ `http://localhost:8000`; chưa mở meeting cũ hiển thị report/minute/tasks từ Node API thật. Đã test contract qua Fastify `inject` + WebSocket thật (server listen ephemeral).
2. **`stt-worker` Phase 6C chưa tồn tại**: `LocalWorkerClient` đã test với HTTP server giả localhost; `/health` thật hiện trả `local_whisper.installed=false`, `local_zipformer.installed=false`, `local_worker.available=false` (đúng khi chưa có worker). Chưa chạy offline bằng worker thật.
3. **Groq thật chưa gọi** (đúng yêu cầu không dùng quota/key): provider được test bằng fetch mock (multipart, retry/Retry-After, model fallback, auth). Chưa xác nhận với Groq API thật.
4. **Map-reduce insights >7500 ký tự**: logic đã port (`server/src/services/insights.ts:524`) nhưng chưa có test chạy nhánh này (có sleep 4s giữa chunk như Python); test hiện phủ single-request + failure/fallback tasks.
5. **Audio >20MB split thực tế**: đã test `splitAudioFile` với chunk duration 1s trên audio 3s (offset thực) và test checkpoint 2 chunk bằng fake audio service; chưa tạo file >20MB thật để đi qua nhánh `comp_size > SAFE_CHUNK_BYTES`.
6. **Script `scripts/parity-check.mjs` dual-run Python vs Node chưa tạo/chạy**: parity được xác minh bằng đọc `backend/main.py`/`frontend_v2` + test khóa status/keys/serialize + smoke migrate. Chưa có harness chạy song song hai server để diff JSON tự động.
7. **`server/.env.example` không tạo được**: host từ chối ghi file `.env*` (`Permission denied`). Biến môi trường đầy đủ đã ghi trong `server/README.md` và validate bởi Zod tại `server/src/config.ts`.
8. **`server/src/services/live.ts` không tách riêng**: helper `livePaths`/`queueLiveFinalize` nằm trong `server/src/routes/live.ts` (khác danh sách file dự kiến trong plan, không ảnh hưởng hành vi).
9. **DOCX formatting đơn giản hơn Python**: dùng `docx` tables/borders/shading/fonts tương đương về nội dung & thứ tự section; không có header/footer page number; tên file `Content-Disposition` chỉ ASCII (Node HTTP header không nhận Unicode).
10. **Restart Node giữa transcribe thật / p95 < 50ms / memory sau 10 record**: chưa benchmark thật; recovery được test logic (`recoverIncomplete` + tick) và startup smoke; chưa đo p95/memory. Smoke response time log ~0.4–3.5ms cho các request local.
11. **npm 11 `allowScripts` warning**: `npm install` báo `better-sqlite3`/`esbuild` install scripts chưa approve; runtime vẫn chạy đúng (better-sqlite3 native load OK, Vitest/esbuild OK trên Node 26.13.0/npm 11.20.0) — nếu CI dùng `npm ci --ignore-scripts` sẽ cần approve/rebuild native module.
12. **Canonical `%LOCALAPPDATA%\LaxisAssistant` thật chưa chạy**: theo yêu cầu test tránh chạm canonical thật; chỉ chạy canonical logic trên temp `LAXIS_DATA_DIR` (smoke).
