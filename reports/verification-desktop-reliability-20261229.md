# Laxis Desktop Reliability — Verification Report (2026-12-29)

## 1. Phạm vi & Quyết định kỹ thuật
- **Branch:** `fix/desktop-reliability`
- **Thành phần:** Electron shell (`desktop/`), Fastify TS server (`server/`), Next.js standalone UI (`frontend_v2/`), Python STT worker (`stt-worker/`).
- **Quyết định triển khai Phase 1:**
  - **CPU-only tạm thời cho STT:** `desktop/src/main.ts` truyền `LOCAL_WHISPER_DEVICE=cpu` và `LOCAL_WHISPER_COMPUTE_TYPE=int8` (cho phép override qua env), đồng thời `stt-worker` sticky-disable CUDA ngay khi lần gọi CUDA đầu tiên thất bại để tránh treo ở các request kế tiếp.
  - **Groq-first STT (final + live caption) với fallback local:** `desktop/src/main.ts` đặt default `STT_PROVIDER_ORDER='groq,local_worker'`; `server/src/routes/live.ts` ưu tiên `groq` cho live partial (cửa sổ trượt 4s, throttle 1.6s / step 1.5s chống 429, timeout 9s, maxRetries 1) và tự động fallback ngay sang `local_zipformer`/`local_whisper` khi Groq lỗi hoặc rate-limit. Chi tiết benchmark xem `reports/plan-live-caption-speed.md`.
  - **Legacy `.env` migration:** `desktop/src/main.ts` nạp `dataDir/.env` (`%LOCALAPPDATA%\LaxisAssistant\.env`); nếu thiếu `GROQ_API_KEY` hoặc `OPENAI_API_KEY` thì đọc từ `LAXIS_LEGACY_ENV` hoặc `backend/.env` và append các key còn thiếu sang `dataDir/.env` (không ghi đè key sẵn có, không log giá trị secret, không đưa `.env` vào git hay installer).
  - **Bundle `ffmpeg.exe` + `ffprobe.exe`:** `desktop/prepare-ffmpeg.ps1` copy binary thật từ `PATH` vào `desktop/vendor/ffmpeg/` (ignored trong `.gitignore`), `desktop/electron-builder.yml` map `vendor/ffmpeg` -> `ffmpeg`, và `desktop/src/main.ts` set `FFMPEG_PATH` / `FFPROBE_PATH` cho `serverEnv` khi file tồn tại trong `resources/ffmpeg/`.
  - **Sửa lock `use-recorder.ts` & thêm HTTP `Range`:** Khắc phục race condition khi `flushPendingChunks` chạy lúc hàng đợi rỗng làm kẹt lock vĩnh viễn; bổ sung `206 Partial Content` / `416 Range Not Satisfiable` cho `GET /api/transcriptions/:id/audio`.
  - **Live caption bằng STT local (tối ưu O(1) với PCM AudioWorklet):** Client tap micro qua `AudioWorklet` (`frontend_v2/src/lib/pcm-tap.ts`, 16kHz mono PCM16, chunk 0.5s) gửi `{ type: 'pcm' }` song song với `MediaRecorder` WebM; server (`server/src/services/live-partial.ts` + `server/src/routes/live.ts`) pre-warm `local_zipformer` khi tạo session, ghép WAV 44-byte trong RAM (không qua `ffmpeg`), transcribe cửa sổ trượt 6s (commit từng dòng, hard cap 8s, throttle 650ms) và gửi `{ type: 'partial', text, committedLines, interim }`; giữ fallback WebM snapshot nếu trình duyệt không hỗ trợ `AudioWorklet`. Chi tiết plan & benchmark xem `reports/plan-live-caption-speed.md`.

## 2. Danh sách file sửa / thêm
- `.gitignore` — ignore `desktop/vendor/ffmpeg/`.
- `desktop/prepare-ffmpeg.ps1` — script bundle `ffmpeg.exe` và `ffprobe.exe` (resolve symlink WinGet).
- `desktop/build-installer.ps1` — gọi `prepare-ffmpeg.ps1` trước khi build.
- `desktop/electron-builder.yml` — thêm `extraResources` cho `vendor/ffmpeg` -> `ffmpeg`.
- `desktop/src/main.ts` — `LOCAL_WHISPER_DEVICE=cpu`, `LOCAL_WHISPER_COMPUTE_TYPE=int8`, `STT_PROVIDER_ORDER='local_worker,groq'`, `ensureEnvKeysFromLegacy`, `FFMPEG_PATH`/`FFPROBE_PATH`.
- `stt-worker/providers/faster_whisper_gpu.py` — thêm `_cuda_disabled` sticky fallback khi CUDA fail.
- `stt-worker/tests/test_worker.py` — thêm regression test `test_faster_whisper_cuda_failure_disables_cuda_for_subsequent_requests`.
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
| Server unit/integration + Range + Live Partial | `cd server; npm test; npm run typecheck; npm run build` | **PASS** — `9` test files, `58` tests passed (gồm `audio-range.test.ts` và 6 test Groq-first/fallback trong `live-partial.test.ts`), `tsc --noEmit` & `tsc` exit `0`. |
| STT worker unit tests | `python -m pytest stt-worker/tests -q` | **PASS** — `30 passed, 24 subtests passed`. |
| Frontend chunk flusher + lint + typecheck + build | `cd frontend_v2; ..\server\node_modules\.bin\tsx.cmd --test src/lib/chunk-flusher.test.ts; npx tsc --noEmit; npm run lint; npm run build` | **PASS** — `3` tests passed, `tsc --noEmit` exit `0`, `eslint` exit `0`, `next build` (sau retry advisory) exit `0`. |
| Desktop TypeScript build | `cd desktop; npm run build:main` | **PASS** — `tsc -p tsconfig.json` exit `0`. |
| Bundled ffmpeg | `powershell -NoProfile -ExecutionPolicy Bypass -File desktop/prepare-ffmpeg.ps1` | **PASS** — `ffmpeg.exe` (`211.9 MB`), `ffprobe.exe` (`211.7 MB`) vào `desktop/vendor/ffmpeg/`. |
| Portable single-file `.exe` | `cd desktop; npx electron-builder --win portable --x64 --prepackaged release/win-unpacked --publish never` | **PASS** — Tạo `desktop/release/Laxis-Setup-0.1.0.exe` (`372,443,182` bytes / `355.2 MB`), chạy trực tiếp được từ 1 file duy nhất (không cần bước trích xuất uninstaller). |
| Local CPU E2E trên resources bản cài | `verify_local_cpu.py` (`STT_PROVIDER_ORDER=local_worker,groq`, `LOCAL_WHISPER_DEVICE=cpu`) | **PASS** — `/health` `stt_order=["local_worker","groq"]`, `device="cpu"`; worker `/transcribe` 3 lần liên tiếp: `1695 ms`, `744 ms`, `738 ms` (`local_whisper` / `cpu`); server `POST /api/transcriptions` 2 wav liên tiếp: `completed` + `has_summary=true` (`4069 ms`, `2588 ms`). |
| Live recording + Live Captions UI (Playwright, Groq-first) | `python "$env:TEMP\opencode\laxis_ui_final.py"` (`STT_PROVIDER_ORDER=groq,local_worker`, 10s fake mic) | **PASS** — `console_errors=[]`, `ws_ready_text=true`, `mr_data_events=4`, `audio_ws_frames=22`, `partial_count=4`, `first_partial_ms=2181` (`groq`), `still_placeholder=false`, `live_panel_has_partial_text=true`; sau stop `completed=true`, `groq / cloud`, `Tổng quan` (insights OK). |
| Groq-first Upload 2x + `/ask` + 60s Stream + Fallback | `verify_groq_first_e2e.py` | **PASS** — Upload Groq 2x completed (`11108 ms`, `1616 ms`, `has_summary=true`), `ask_ok=true`; stream 60s: `29` partials, `first_partial_s=2.11s` (`groq` ~2s cadence, tự chuyển `local_zipformer` ~1s cadence khi gặp 429); khi Groq lỗi: upload fallback `2814 ms`, live fallback `first_partial_s=1.66s` (`local_zipformer`). |

## 4. Residual / Ghi chú
- **NSIS Installer vs Portable `.exe`:** Target `nsis` của `electron-builder` tạo `win-unpacked` và `laxis-desktop-0.1.0-x64.nsis.7z` (~395.7 MB) thành công nhưng bước chạy stub `Laxis-Setup-0.1.0.exe` với `__COMPAT_LAYER=RunAsInvoker` để trích xuất uninstaller trả exit code `3221225794` (`0xC0000142`). Để user có ngay 1 file `.exe` chạy được, đã đóng gói target `portable` từ `win-unpacked`: `desktop/release/Laxis-Setup-0.1.0.exe` (`372,443,182` bytes / `355.2 MB`, không chạy lại NSIS để tránh ghi đè file portable hợp lệ). Đồng thời `desktop/release/win-unpacked/resources` và `%LOCALAPPDATA%\Programs\Laxis\resources` đã được đồng bộ và verify hoạt động đầy đủ.
- **Model Whisper `small`:** Chưa bundle sẵn model `small` trong `backend/data/models` (hiện fallback sang `base` đã cached).
- **Secrets:** Không đưa `.env` / API key vào git hay installer; key được giữ cục bộ tại `%LOCALAPPDATA%\LaxisAssistant\.env`.
- **Môi trường & GUI:** AV/Norton trên máy có thể ảnh hưởng tới quá trình chạy/trích xuất `.exe` mới tạo; Electron GUI đầy đủ chưa được tự động hóa test toàn phần (mới verify qua Playwright trên frontend + server + stt-worker bản cài).
