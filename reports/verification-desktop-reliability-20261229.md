# Laxis Desktop Reliability — Verification Report (2026-12-29)

## 1. Phạm vi & Quyết định kỹ thuật
- **Branch:** `fix/desktop-reliability`
- **Thành phần:** Electron shell (`desktop/`), Fastify TS server (`server/`), Next.js standalone UI (`frontend_v2/`), Python STT worker (`stt-worker/`).
- **Quyết định triển khai Phase 1:**
  - **CPU-only tạm thời cho STT:** `desktop/src/main.ts` truyền `LOCAL_WHISPER_DEVICE=cpu` và `LOCAL_WHISPER_COMPUTE_TYPE=int8` (cho phép override qua env), đồng thời `stt-worker` sticky-disable CUDA ngay khi lần gọi CUDA đầu tiên thất bại để tránh treo ở các request kế tiếp.
  - **Thanh Usage theo limit Groq API hàng ngày:** `server/src/routes/misc.ts` đổi `/api/usage` sang thống kê trong **ngày hôm nay** (UTC day start: `00:00:00 UTC`), `minutes_limit` đọc từ `GROQ_USAGE_LIMIT_MINUTES` (mặc định `120` phút/ngày, cho phép override qua `dataDir/.env`), trả kèm `window: 'day'` và `resets_at`. Frontend `Sidebar` đổi nhãn `"Gói Basic"` -> `"Groq API"` và `"phút hôm nay đã dùng"`.
  - **Tinh gọn kiến trúc (Option A + Portable-only):** Bỏ trang `"Bàn phím giọng nói"` (Web Speech), bỏ hoàn toàn `local_whisper` / `faster-whisper` (chỉ giữ `local_zipformer` làm fallback offline cho `vi`/`auto`; `stt-worker` onedir giảm từ `294.2 MB` xuống `136.1 MB`), và bỏ target `nsis` để chỉ đóng gói `Laxis-Portable-0.1.0.exe`.
  - **Groq-first STT (final + live caption) với fallback `local_zipformer`:** `desktop/src/main.ts` đặt default `STT_PROVIDER_ORDER='groq,local_worker'` và `STT_WORKER_PROVIDER_ORDER='local_zipformer'`; `server/src/routes/live.ts` ưu tiên `groq` cho live partial (`selectPartialProviders`: `vi`/`auto` -> `['groq', 'local_zipformer']`, `en` -> `['groq']`) và fallback ngay sang `local_zipformer` khi Groq lỗi hoặc rate-limit. Chi tiết benchmark xem `reports/plan-live-caption-speed.md`.
  - **Legacy `.env` migration:** `desktop/src/main.ts` nạp `dataDir/.env` (`%LOCALAPPDATA%\LaxisAssistant\.env`); nếu thiếu `GROQ_API_KEY` hoặc `OPENAI_API_KEY` thì đọc từ `LAXIS_LEGACY_ENV` hoặc `backend/.env` và append các key còn thiếu sang `dataDir/.env` (không ghi đè key sẵn có, không log giá trị secret, không đưa `.env` vào git hay installer).
  - **Bundle `ffmpeg.exe` + `ffprobe.exe`:** `desktop/prepare-ffmpeg.ps1` copy binary thật từ `PATH` vào `desktop/vendor/ffmpeg/` (ignored trong `.gitignore`), `desktop/electron-builder.yml` map `vendor/ffmpeg` -> `ffmpeg`, và `desktop/src/main.ts` set `FFMPEG_PATH` / `FFPROBE_PATH` cho `serverEnv` khi file tồn tại trong `resources/ffmpeg/`.
  - **Sửa lock `use-recorder.ts` & thêm HTTP `Range`:** Khắc phục race condition khi `flushPendingChunks` chạy lúc hàng đợi rỗng làm kẹt lock vĩnh viễn; bổ sung `206 Partial Content` / `416 Range Not Satisfiable` cho `GET /api/transcriptions/:id/audio`.
  - **Live caption bằng STT local (tối ưu O(1) với PCM AudioWorklet):** Client tap micro qua `AudioWorklet` (`frontend_v2/src/lib/pcm-tap.ts`, 16kHz mono PCM16, chunk 0.5s) gửi `{ type: 'pcm' }` song song với `MediaRecorder` WebM; server (`server/src/services/live-partial.ts` + `server/src/routes/live.ts`) pre-warm `local_zipformer` khi tạo session, ghép WAV 44-byte trong RAM (không qua `ffmpeg`), transcribe cửa sổ trượt 6s (commit từng dòng, hard cap 8s, throttle 650ms) và gửi `{ type: 'partial', text, committedLines, interim }`; giữ fallback WebM snapshot nếu trình duyệt không hỗ trợ `AudioWorklet`. Chi tiết plan & benchmark xem `reports/plan-live-caption-speed.md`.

## 2. Danh sách file sửa / thêm
- `.gitignore` — ignore `desktop/vendor/ffmpeg/`.
- `desktop/prepare-ffmpeg.ps1` — script bundle `ffmpeg.exe` và `ffprobe.exe` (resolve symlink WinGet).
- `.env.example` — thêm cấu hình mẫu `GROQ_USAGE_LIMIT_MINUTES=120` và `STT_WORKER_PROVIDER_ORDER=local_zipformer`.
- `desktop/electron-builder.yml` & `desktop/build-installer.ps1` — bỏ `nsis`, chỉ build target `portable` (`Laxis-Portable-${version}.${ext}`).
- `desktop/src/main.ts` — bỏ `LOCAL_WHISPER_*`, đặt `STT_WORKER_PROVIDER_ORDER='local_zipformer'`, `STT_PROVIDER_ORDER='groq,local_worker'`, `ensureEnvKeysFromLegacy`, `FFMPEG_PATH`/`FFPROBE_PATH`.
- `stt-worker/` — xóa `providers/faster_whisper_gpu.py`, cập nhật `config.py`, `providers/__init__.py`, `worker.py`, `build.ps1`, `tests/test_worker.py` chỉ giữ `local_zipformer`.
- `frontend_v2/` — xóa `components/VoiceKeyboardView.tsx`, `types/speech.ts`; cập nhật `Sidebar.tsx`, `SettingsView.tsx`, `app/page.tsx`, `types/meeting.ts`, `lib/i18n.ts` (bỏ Keyboard & Local Whisper, đổi Usage bar sang `Groq API` / `120` phút/ngày).
- `server/src/config.ts` & `server/src/routes/misc.ts` — thêm `GROQ_USAGE_LIMIT_MINUTES` (default `120`) và `/api/usage` theo ngày UTC.
- `server/src/services/stt/index.ts` & `server/src/routes/live.ts` — bỏ `local_whisper` khỏi health/fallback/partial (`vi`/`auto` fallback `local_zipformer`, `en` chỉ `groq`).
- `frontend_v2/src/lib/chunk-flusher.ts` — tách helper `drainPendingAudioChunks` an toàn trước race condition.
- `frontend_v2/src/lib/chunk-flusher.test.ts` — 3 unit test cho `drainPendingAudioChunks`.
- `frontend_v2/src/lib/pcm-tap.ts` — AudioWorklet 16kHz mono PCM16 tap (0.5s chunk) cho live caption nhanh.
- `frontend_v2/src/hooks/use-recorder.ts` — dùng `drainPendingAudioChunks`, bỏ Web Speech API, gửi PCM tap + nhận WS `partial` (`committedLines` + `interim`).
- `server/src/types.ts` — thêm optional `provider` và `timeoutMs` vào `SttChunkInput`.
- `server/src/services/stt/localWorkerClient.ts` — truyền `provider`, `timeoutMs` và thêm `warmup()`.
- `server/src/services/audio.ts` — thêm `convertToMono16kWav`.
- `server/src/services/live-partial.ts` — `buildWavBuffer` và `PcmPartialAccumulator` (cửa sổ trượt O(1)).
- `server/src/routes/live.ts` — xử lý stream `pcm` + fallback WebM snapshot + pre-warm `local_zipformer`.
- `server/test/live-partial.test.ts` — 5 test cho `selectPartialProviders`, `LocalWorkerClient`, `PcmPartialAccumulator`, và WS `partial` (WebM + PCM).
- `server/src/routes/audio.ts` — hỗ trợ HTTP `Range` (`Accept-Ranges: bytes`, `206`, `416`).
- `server/test/audio-range.test.ts` — 3 test case kiểm tra `206` và `416`.

## 3. Lệnh kiểm tra & Kết quả thực tế

| Hạng mục | Lệnh chạy | Kết quả |
|---|---|---|
| Server unit/integration + Usage + Range + Live Partial | `cd server; npm test; npm run typecheck; npm run build` | **PASS** — `9` test files, `59` tests passed (gồm `/api/usage` theo ngày + `GROQ_USAGE_LIMIT_MINUTES` override, `audio-range.test.ts`, `live-partial.test.ts`), `tsc --noEmit` & `tsc` exit `0`. |
| STT worker unit tests & onedir build | `python -m pytest stt-worker/tests -q`; `stt-worker/build.ps1 -Mode onedir` | **PASS** — `22 passed, 24 subtests passed`; `stt-worker` onedir giảm từ `294.2 MB` xuống **`136.1 MB`** (`stt-worker.exe` `18.9 MB`). |
| Frontend chunk flusher + lint + typecheck + build | `cd frontend_v2; ..\server\node_modules\.bin\tsx.cmd --test src/lib/chunk-flusher.test.ts; npx tsc --noEmit; npm run lint; npm run build` | **PASS** — `3` tests passed, `tsc --noEmit` exit `0`, `eslint` exit `0`, `next build` (sau retry advisory) exit `0`. |
| Desktop TypeScript build | `cd desktop; npm run build:main` | **PASS** — `tsc -p tsconfig.json` exit `0`. |
| Bundled ffmpeg | `powershell -NoProfile -ExecutionPolicy Bypass -File desktop/prepare-ffmpeg.ps1` | **PASS** — `ffmpeg.exe` (`211.9 MB`), `ffprobe.exe` (`211.7 MB`) vào `desktop/vendor/ffmpeg/`. |
| Portable single-file `.exe` | `cd desktop; npx electron-builder --win portable --x64 --prepackaged release/win-unpacked --publish never` | **PASS** — Tạo `desktop/release/Laxis-Portable-0.1.0.exe` (`337,521,520` bytes / **`321.9 MB`**), chạy trực tiếp từ 1 file duy nhất (đã xóa `Laxis-Setup-0.1.0.exe` / `.nsis.7z`). |
| Live recording + UI cleanup + Groq API Usage (Playwright) | `python "$env:TEMP\opencode\laxis_ui_final.py"` (`STT_PROVIDER_ORDER=groq,local_worker`, 10s fake mic) | **PASS** — `has_keyboard_nav=false`, `has_groq_api_usage=true`, `has_120_limit=true`, `has_basic_plan=false`, `settings_has_local_whisper=false`, `settings_has_model_missing=false`, `settings_has_zipformer=true`; `console_errors=[]`, `first_partial_ms=2199` (`groq`), `partial_count=3`, `still_placeholder=false`; sau stop `completed=true`, `groq / cloud`, `Tổng quan` (insights OK). |
| Groq-first Upload 2x + `/ask` + 60s Stream + Fallback | `verify_groq_first_e2e.py` | **PASS** — Upload Groq 2x completed (`1641 ms`, `1942 ms`, `has_summary=true`), `ask_ok=true`; stream 60s: `35` partials, `first_partial_s=1.98s` (`groq`, tự chuyển `local_zipformer` khi 429); khi Groq lỗi: upload fallback `723 ms`, live fallback `first_partial_s=1.67s` (`local_zipformer`). |

## 4. Residual / Ghi chú
- **Fallback offline cho tiếng Anh:** Do đã bỏ `local_whisper` / `faster-whisper` (Option A) để tinh gọn dung lượng (`stt-worker` giảm 158 MB), khi Groq lỗi/offline, fallback `local_zipformer` hỗ trợ tốt tiếng Việt (`vi`/`auto`); tiếng Anh (`en`) không còn model offline riêng.
- **Portable-only:** Đã bỏ target NSIS (trước đó lỗi `0xC0000142` ở bước trích xuất uninstaller) và đóng gói duy nhất `desktop/release/Laxis-Portable-0.1.0.exe` (`321.9 MB`). Đồng thời `desktop/release/win-unpacked/resources` và `%LOCALAPPDATA%\Programs\Laxis\resources` đã được đồng bộ và verify.
- **Groq rate-limit & privacy:** Ghi âm live dài liên tục với Groq-first có thể chạm rate-limit 429 (tự cooldown 30s + fallback `local_zipformer` cho `vi`/`auto`); dữ liệu audio được gửi lên Groq cloud khi có key (có thể override `STT_PROVIDER_ORDER=local_worker,groq` trong `dataDir/.env`).
- **Secrets & Môi trường:** Không đưa `.env` / API key vào git hay portable `.exe`; key được giữ cục bộ tại `%LOCALAPPDATA%\LaxisAssistant\.env`. Next.js `16.4.0` còn cảnh báo security advisory khi `next build`.
