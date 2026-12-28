# Laxis Speech-to-Text — Node.js Server (Phase 6B)

Fastify 5 + TypeScript strict + Zod + Drizzle ORM + better-sqlite3 + `@fastify/websocket` + `docx`.
API-compatible with the Python backend in `../backend/` (kept as reference/legacy until cutover).

## Scripts

```powershell
npm install
npm run dev        # tsx watch src/index.ts
npm run typecheck  # tsc -p tsconfig.json --noEmit
npm test           # vitest run (no network/Groq calls; temp DB/audio)
npm run build      # tsc -> dist/
npm start          # node dist/index.js
```

## Environment variables

`src/config.ts` validates env with Zod. A `.env` file in `server/` is loaded by `dotenv` (never commit it).

| Variable | Default | Notes |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address (localhost only by default) |
| `PORT` | `8000` | Frontend dev calls `http://localhost:8000` |
| `LAXIS_DATA_DIR` | `%LOCALAPPDATA%\LaxisAssistant` (Windows) / `~/.laxis-assistant` | Root for audio/backups/models/logs/trash + default DB |
| `DATABASE_URL` | `sqlite:///<DATA_DIR>/database.db` | SQLite URL override |
| `DB_PATH` | `<DATA_DIR>/database.db` | Direct file override (wins over `DATABASE_URL`) |
| `AUDIO_STORAGE_PATH` | `<DATA_DIR>/audio` | Audio root; trash is `<AUDIO_STORAGE_PATH>/_trash` |
| `MAX_UPLOAD_BYTES` | `524288000` (500 MB) | Multipart upload limit |
| `FRONTEND_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | CORS allow-list |
| `LAXIS_LOCAL_TOKEN` | unset | When set, `/api/*` requires header `x-laxis-token`; `/health` stays open; WS accepts `x-laxis-token` header or `?token=` query |
| `GROQ_API_KEY` / `OPENAI_API_KEY` | unset | LLM + Groq Whisper key (never logged) |
| `GROQ_BASE_URL` | `https://api.groq.com/openai/v1` when Groq key is set | OpenAI-compatible base URL |
| `STT_GROQ_MODELS` | `whisper-large-v3-turbo,whisper-large-v3` | Groq fallback chain |
| `STT_PROVIDER_ORDER` | `groq,local_worker` | STT provider chain (aliases `local`, `local_whisper`, `local_zipformer` map to the local worker) |
| `STT_MAX_RETRIES` | `3` | Groq attempts per model (honours `Retry-After`, backoff capped 35s) |
| `LOCAL_WORKER_URL` | `http://127.0.0.1:8765` | Phase 6C `stt-worker` HTTP sidecar (`/health`, `/transcribe`) |
| `LOCAL_WORKER_TIMEOUT_SECONDS` | `600` | `/transcribe` timeout |
| `OPENAI_TIMEOUT_SECONDS` | `120` | LLM/STT HTTP timeout |
| `OPENAI_TRANSCRIPTION_PROMPT_VI` / `_EN` | built-in prompt | Optional STT prompt override |
| `OPENAI_INSIGHTS_MODEL` | unset | First model for insights/answer/diarization |
| `WORKER_POLL_SECONDS` | `0.5` | Durable worker poll interval |
| `JOB_STALE_SECONDS` | `900` | Watchdog threshold for running jobs |
| `MAX_JOB_ATTEMPTS` | `3` | Watchdog marks failed after this many claims |
| `BACKUP_KEEP` | `10` | SQLite backups kept per directory |
| `FFMPEG_PATH` / `FFPROBE_PATH` / `NVIDIA_SMI_PATH` | `ffmpeg` / `ffprobe` / `nvidia-smi` | Binary overrides |
| `LEGACY_DB_PATH` | `../backend/database.db` | Legacy DB used for one-time migration on canonical data dir |
| `DISABLE_LEGACY_MIGRATION` / `DISABLE_STORAGE_PREP` | unset | Set `1` to skip migration / startup backup |
| `LOG_LEVEL` | `info` | Fastify/pino level (`silent` disables logging) |

## API routes (parity with `backend/main.py`)

- `GET /health` → `{status, stt_configured, data_dir_writable, stt:{order, groq_configured, groq_models, gpu, local_whisper, local_zipformer, local_worker}}` (no secrets; calls local worker `/health` when available)
- `POST /api/transcriptions` (multipart `file` + form fields, 202) / `GET /api/transcriptions` (`limit,offset,search,status,language,folder,shared`)
- `GET|PATCH|DELETE /api/transcriptions/:id`
- `GET|POST /api/transcriptions/:id/audio`
- `PATCH /api/transcriptions/:id/rename-speaker`
- `POST /api/transcriptions/:id/retry-insights`, `POST /api/transcriptions/:id/retry-transcription` (202)
- `POST /api/transcriptions/:id/ask`, `GET /api/transcriptions/:id/minute.docx`, `GET /api/transcriptions/:id/export`
- `GET /api/folders`, `GET /api/usage`
- `GET|POST /api/tasks`, `PATCH|DELETE /api/tasks/:id`
- `POST /api/web-speech-finalize` (202; durable in-process insights queue, no FastAPI BackgroundTasks)
- `POST /api/live-sessions`, `WS /ws/live/:session_id`
- `POST /api/maintenance/recover`, `POST /api/maintenance/backup`

Errors use `{ "detail": "..." }` (string detail), matching the frontend `apiFetch` error parser.
Validation failures return 422; unsupported audio MIME/extension 415; invalid audio bytes 422 (ffprobe);
missing audio 404; duplicate processing 409; overlarge upload 413.

## Storage, migration, backup

- Startup on the canonical DB creates dirs, migrates legacy `backend/database.db` once (idempotent, backup first), and runs a daily SQLite backup (`.backup()` + `PRAGMA integrity_check`, keep `BACKUP_KEEP`). In `NODE_ENV=test` storage prep is skipped.
- `DELETE /api/transcriptions/:id` attempts a `pre-delete` backup and moves audio to `<AUDIO_DIR>/_trash`; `POST .../audio` trashes the previous file.
- Schema is SQLite-compatible with the Python tables (`transcriptions`, `tasks`, `live_sessions`), adds `transcription_chunks` (per-chunk STT checkpoint/resume) and `schema_migrations`.

## Security notes

- Default bind is `127.0.0.1`; set `LAXIS_LOCAL_TOKEN` to require `x-laxis-token` on `/api/*`.
- Secrets are read only from env; logger redacts `authorization`, `x-laxis-token`, `cookie` headers.
- Upload MIME + extension are validated and ffprobe must report a positive duration before a row is created.
