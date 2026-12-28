# AUDIT & KẾ HOẠCH TỐI ƯU SPEECH-TO-TEXT (LOCAL-FIRST + GPU + DESKTOP) — HANDOFF CHO CODEX (REV 2)

- **Ngày audit / cập nhật:** 2026-12-28 — **Rev 2:** bổ sung tối ưu GPU cho Phase 3 + **Phase 6** (Frontend TSX redesign, Node.js backend, Electron installer `.exe` đa máy)
- **Người thực hiện:** AI audit agent (DeepSeek V4.1 Flash) — không sửa source code trong lượt audit này
- **Workspace:** `C:\Users\Acer\Desktop\My carrer\speech to text`
- **Trạng thái:** Rev 2 — Phase 0–2 giữ nguyên; Phase 3 đã chỉnh theo hướng **GPU-first + local Zipformer CPU fallback**; Phase 6 là đề xuất kiến trúc đích (TSX + Node.js + Electron NSIS); cần user chốt D1–D10 ở §8
- **Phạm vi:** `backend/`, `frontend_v2/`, `launcher.py`, `build_exe.ps1`, `run_app.bat`, dữ liệu `backend/database.db`, thư mục audio, môi trường Python/FFmpeg trên laptop; dự kiến Phase 6 thêm `server/` (Node.js/Fastify), `desktop/` (Electron), `stt-worker/` (GPU STT sidecar)
- **Phân loại dữ liệu:** Nội bộ / bí mật (transcript & audio cuộc họp có thể chứa PII khách hàng)
- **High-risk:** Có (audio người dùng, DB, migration dữ liệu, xóa file, đóng gói installer) → bắt buộc backup trước khi sửa, không xóa record cũ, không in `.env`

> Ghi chú: "Speed2Tech" trong yêu cầu được hiểu là **Speech-to-Text (STT)**. Toàn bộ kết luận audit ban đầu dựa trên code + DB + test cô lập ngày 2026-12-28, không dựa vào các file `MASTER_PLAN_*.md` cũ (các file đó đã stale một phần so với code hiện tại).
>
> **Rev 2 tóm tắt thay đổi:**
> 1. **Phase 3 (GPU):** local STT ưu tiên **faster-whisper trên CUDA GPU RTX 3050 4GB** (`small`/`base`, `int8_float16`), luôn có **sherpa-onnx Zipformer-vi-30M int8 CPU** (non-Whisper, ~32MB, cực nhẹ) làm fallback offline; hướng dẫn VRAM/compute type/health/benchmark.
> 2. **Phase 6 mới:** chuyển frontend sang **TypeScript/TSX + Tailwind + shadcn/ui** và redesign đẹp hơn; chuyển backend chính sang **Node.js (Fastify + TypeScript)**; đóng gói **Electron + electron-builder NSIS** thành `Laxis-Setup-<version>.exe` cài per-user trên mọi Windows 10/11 x64, không cần cài Python/Node/FFmpeg, có first-run wizard + auto-update.

---

## 1. KẾT LUẬN NHANH (TL;DR)

**Chưa hoàn thiện.** Hệ thống hiện **không đạt** mục tiêu "bấm ghi âm trên laptop → tự động có transcript → tự đóng gói thành 1 record hoàn chỉnh, không cần thao tác tay".

| Câu hỏi của user | Kết luận | Bằng chứng chính |
|---|---|---|
| Record audio rồi tự transcript + lưu record hoàn chỉnh chưa? | ❌ **Chưa**. Luồng ghi âm chính (MediaRecorder → `POST /api/transcriptions`) bị **415 Unsupported Media Type** với MIME thực tế của Chromium/Edge; UI còn crash khi record có action items | Test cô lập: `audio/webm;codecs=opus` → 415, `audio/mp3` → 415. ESLint: `Report.js:167 'idx' is not defined` |
| Có bị mất data không? | ⚠️ **Có, đang có dấu vết mất data thật**. Record mới nhất 31m40s kẹt `processing`, **không có audio**, không có insights; 15/15 record không có file audio; ghi âm live chỉ nằm trong RAM | DB: id 15 `Restored Recording`, `status=processing`, `original_audio_path=NULL`, `updated_at ≈ created_at`; tất cả `original_audio_path=NULL`; thư mục audio rỗng |
| List data nằm ở đâu? | ⚠️ **Đang split-brain 3 nơi**. Data thật nằm ở `backend/database.db` (15 record); `database.db` ở root rỗng; bản desktop dùng `%LOCALAPPDATA%\LaxisAssistant\database.db` (chưa tồn tại) → mở bản desktop sẽ thấy **list rỗng** | `launcher.py:20,55-56`; `database.py:6`; kiểm tra 3 DB |
| Rủi ro khi "hết whisper model" / Groq không khả dụng? | 🔴 **Rủi ro cao, single point of failure**. STT 100% gọi Groq cloud `whisper-large-v3-turbo`; không có fallback model STT, không có local Whisper, retry chỉ 3 lần (1s, 2s), không resume chunk, không retry-transcription | `stt_service.py:46-55,115-143,185-244`; chưa có provider khác |
| Kiến trúc/code hiện tại? | ⚠️ Chạy được vài phần (upload `audio/webm` chuẩn → 202; insights/DOXC có code), nhưng nhiều nhánh chết/lỗi: `/ws/live` backend có mà frontend không dùng; nhánh attach audio trong `stopWebSpeech` không bao giờ chạy; không có test; `Laxis.exe` chưa build | Xem §3, §5 |

**3 việc phải sửa ngay để cứu mục tiêu (Phase 1):**
1. Chấp nhận MIME có tham số (`audio/webm;codecs=opus`) + `audio/mp3` + content-type rỗng; kiểm tra bằng ffprobe.
2. Sửa crash `Report.js` (`idx` undefined) và `MeetingDetail.js` (`question` undefined) + thêm ErrorBoundary.
3. Có cơ chế phục hồi record kẹt `processing` + `retry-transcription` từ audio đã lưu; không để UI ẩn toàn bộ nội dung khi đang processing.

---

## 2. KIẾN TRÚC THỰC TẾ ĐANG CHẠY (không phải như README mô tả)

```text
[Desktop window / Browser]
  ├─ Web Speech API (Google cloud) ──► live captions (chỉ để hiển thị)
  └─ getUserMedia → MediaRecorder(stream)  ──► chunks chỉ nằm trong RAM (mediaChunksRef)
        │ (BẮT BUỘC có SpeechRecognition trước khi start; nếu không có thì không record được)
        ▼ bấm STOP
   stopWebSpeech() ──► stopMediaCapture() ──► Blob type = recorder.mimeType (vd audio/webm;codecs=opus)
        │
        ├─ nếu có blob ──► POST /api/transcriptions (multipart)
        │                     └─ lưu file vào AUDIO_DIR → BackgroundTasks.process_transcription()
        │                           └─ ffmpeg → 16kHz mono 32kbps MP3 → (nếu >20MB) split
        │                           └─ Groq Whisper whisper-large-v3-turbo (1 model duy nhất)
        │                           └─ Groq LLM diarization (text-only, không acoustic)
        │                           └─ Groq LLM generate_insights() → SQLite
        │
        └─ nếu KHÔNG có blob ──► POST /api/web-speech-finalize (chỉ text, KHÔNG audio)
                              └─ BackgroundTasks.process_web_speech_finalization()

Storage:
  - Dev (uvicorn chạy từ backend/): backend/database.db + backend/data/audio/
  - Launcher/EXE: %LOCALAPPDATA%\LaxisAssistant\database.db + \audio\   (khác hoàn toàn dev)
  - Root database.db: rỗng, không ai dùng
  - /api/live-sessions + /ws/live/{id}: backend có code nhưng frontend KHÔNG gọi (dead path)
```

**Kiến trúc mục tiêu (local-first, không mất data, không phụ thuộc 1 nhà cung cấp):**

```text
[Desktop app]
  ├─ Record: getUserMedia → MediaRecorder (mime chọn tường minh)
  │    ├─ live captions: Web Speech là OPTIONAL, lỗi/không hỗ trợ không chặn record
  │    └─ audio chunks gửi liên tục (2–5s) qua WebSocket /ws/live/{session_id} (hoặc REST fallback + IndexedDB)
  ▼
[Backend — Phase 1–5: FastAPI Python; Phase 6: Node.js/Fastify TS]
  ├─ Ghi chunk xuống đĩa NGAY (DATA_DIR/audio/<meeting_id>/recording.webm + manifest/sequence)
  ├─ Trạng thái pipeline lưu DB: recording → queued → transcribing → diarizing → analyzing → completed/failed
  ├─ Worker bền (DB job + startup recovery + watchdog), KHÔNG dùng BackgroundTasks in-process cho việc dài
  ├─ STT provider chain (Phase 3):
  │    Groq whisper-large-v3-turbo → whisper-large-v3
  │      → LOCAL faster-whisper GPU (CUDA RTX 3050 4GB: small/base int8_float16; CPU fallback)
  │      → LOCAL sherpa-onnx Zipformer-vi-30M int8 (CPU, non-Whisper, ~32MB, RTF ~0.011)
  │    └─ mọi provider lỗi → giữ audio, status failed_transcription, có nút/API retry; không xóa audio
  ├─ Sau stop/disconnect: tự transcribe → diarize → insights → tasks → export
  └─ DATA_DIR chuẩn (mặc định %LOCALAPPDATA%\LaxisAssistant) + migrate 15 record cũ + backup SQLite tự động
```

**Kiến trúc đích Phase 6 (TSX frontend + Node.js backend + Electron installer):**

```text
[Electron app — Laxis-Setup-X.Y.Z.exe, per-user NSIS]
  ├─ Renderer: Next.js 16 (App Router) + React TSX strict + Tailwind v3 + shadcn/ui
  │    ├─ Zustand (UI state) + TanStack Query (server state)
  │    └─ Next static export (out/) load qua app:// trong Electron BrowserWindow
  │
  ├─ Electron Main (Node runtime, bundled — không cần Node trên máy user)
  │    ├─ Fastify (TypeScript) API server trên 127.0.0.1:<ephemeral> + token nội bộ
  │    │    ├─ SQLite (better-sqlite3 + Drizzle) tại DATA_DIR — schema tương thích DB hiện tại
  │    │    ├─ Job worker bền (same logic Phase 2): queued → transcribing → diarizing → analyzing
  │    │    ├─ ffmpeg/ffprobe bundled (extraResources)
  │    │    ├─ Groq API (STT + LLM insights/diarization) qua HTTPS
  │    │    └─ STT provider chain: Groq → stt-worker local → Zipformer CPU
  │    └─ stt-worker sidecar (local HTTP/stdio JSON-lines):
  │         ├─ faster-whisper CUDA (RTX 3050 4GB, int8_float16) — GPU pack optional
  │         ├─ sherpa-onnx Zipformer-vi-30M int8 CPU (bundled ~32MB, non-Whisper, offline)
  │         └─ CPU fallback cho máy không có NVIDIA
  │
  └─ Installer NSIS + first-run wizard:
       ├─ Chọn data dir, test mic, phát hiện GPU/VRAM, tải/verify model (checksum, resume)
       ├─ Nhập Groq API key → lưu Windows Credential Manager/safeStorage (không plaintext .env)
       └─ electron-updater auto-update (GitHub Releases/generic feed) — tùy chọn, có rollback
```

> **Điểm kiến trúc quan trọng:** GPU local chỉ đáng dùng cho **faster-whisper** (CTranslate2 CUDA). **Zipformer-vi-30M int8** chạy CPU 1 thread đã ~0.011 RTF (~90× realtime) theo docs sherpa-onnx nên không cần chiếm VRAM 4GB. Vì vậy chiến lược khuyến nghị: **Zipformer-vi CPU luôn có sẵn offline + faster-whisper GPU khi máy có NVIDIA**; không cố ép toàn bộ inference GPU vào Node thuần (xem Phase 6B/6C).

---

## 3. BẰNG CHỨNG ĐO ĐƯỢC (SNAPSHOT 2026-12-28)

| # | Kiểm chứng | Kết quả thực tế |
|---|---|---|
| E1 | DB dev `backend/database.db` | 14 `completed`, **1 `processing`** (id 15 `Restored Recording`, source `web_speech`, duration 1900s, `original_audio_path=NULL`, text 8445 ký tự, segments 17689 ký tự, `updated_at` = `created_at` + 12ms → background task chưa hề ghi DB) |
| E2 | Audio trên đĩa | `backend/data/audio/`, `data/audio/` đều **0 file**; `%LOCALAPPDATA%\LaxisAssistant` **chưa tồn tại** |
| E3 | DB root `database.db` | 0 record, 0 task (DB rỗng không dùng) |
| E4 | Test API cô lập (TestClient, DB/audio tạm, dummy key) | `audio/webm;codecs=opus` → **415** `Unsupported audio type`; `audio/mp3` → **415**; `audio/webm` → 202 |
| E5 | ESLint `no-undef:error` trên `frontend_v2/src` | `Report.js:167 'idx' is not defined`; `MeetingDetail.js:132 'question' is not defined`. Tổng rule khác: `react-hooks/refs` 8, `react-hooks/set-state-in-effect` 7, `exhaustive-deps` 1 |
| E6 | Môi trường chạy | System Python 3.13 có `fastapi/openai/sqlalchemy/docx/faster-whisper 1.2.1/torch/pywebview/PyInstaller/pytest/playwright`; `ctranslate2.get_cuda_device_count() = 1`; FFmpeg/FFprobe/Node có trong PATH |
| E7 | Local Whisper đã có sẵn? | HuggingFace cache có `models--Systran--faster-whisper-base` (~295.8 MB); chưa có `small`/`medium` |
| E8 | `.venv` | `.venv` **không có** `fastapi` (chưa cài requirements) → `build_exe.ps1` chưa sẵn sàng; `run_app.bat` dùng system Python nên chạy được dependencies |
| E9 | Đóng gói | `Laxis.exe`, `.build-exe/` **không tồn tại** |
| E10 | `.env` (không in giá trị) | `GROQ_API_KEY` đã set; `GROQ_BASE_URL=https://api.groq.com/openai/v1`; `OPENAI_TRANSCRIPTION_MODEL=whisper-large-v3-turbo` |
| E11 | Test files | Không có test nào trong repo (`*test*`, `*.spec.*`, `pytest.ini` đều không có) |
| E12 | Tiến trình | Port 8000/3000 không có process nào đang listen tại thời điểm audit |
| E13 | Giới hạn của audit | Chưa bấm ghi âm thật bằng micro, chưa gọi Groq API thật, chưa mở UI trình duyệt; các kết luận runtime dựa trên code + DB + test cô lập |

---

## 4. FINDINGS CHI TIẾT (theo mức độ)

### 🔴 P0 — Chặn trực tiếp mục tiêu

**F01 — Luồng ghi âm chính bị 415 vì MIME có tham số `;codecs=opus`**
- Vị trí: `frontend_v2/src/app/page.js:237,334` (Blob type = `recorder.mimeType || 'audio/webm'`); `backend/main.py:33` (`ALLOWED_TYPES` không có `audio/webm;codecs=opus`); `backend/main.py:213-214` và `334-335` (so khớp nguyên chuỗi).
- Bằng chứng: E4 — TestClient trả 415 cho `audio/webm;codecs=opus` và `audio/mp3`.
- Tác động: Chromium/Edge (kể cả WebView2) mặc định MediaRecorder audio cho `audio/webm;codecs=opus` → bấm STOP là upload thất bại; blob audio mất vì chỉ nằm trong RAM. Đây là lý do rất lớn khiến record id 15 phải đi đường "Restored Recording" từ text draft (không audio).
- Fix: helper `_normalize_audio_type(filename, content_type)` trong `main.py` (tách `;`, lowercase, map `audio/mp3 → audio/mpeg`, rỗng thì suy ra từ extension), sau đó xác thực thật bằng `ffprobe` sau khi lưu; áp dụng cho cả `/api/transcriptions` và `/api/transcriptions/{id}/audio`.

**F02 — UI crash khi record có action items (`Report.js` dùng biến `idx` không tồn tại)**
- Vị trí: `frontend_v2/src/components/Report.js:161-186` — `actionItems.map((act) => { ... key={idx} ... })`.
- Bằng chứng: E5 `no-undef`; DB có action_items ở các record id 2,4,5,6,7,8,9,10,11,12,14 → mở tab Notes là throw `ReferenceError: idx is not defined`; không có ErrorBoundary nên có thể trắng trang.
- Fix: `actionItems.map((act, idx) => ...)`; thêm `ErrorBoundary` ở root layout/page; test render meeting có action items.
- Liên quan: `MeetingDetail.js:132` dùng `question` không khai báo trong `(questionOverride ?? question)` → sửa thành `(questionOverride ?? '')` hoặc truyền state question rõ ràng.

**F03 — Record kẹt `processing` vĩnh viễn, không có recovery/watchdog; UI ẩn toàn bộ nội dung**
- Vị trí: `backend/main.py:695-736,778` (BackgroundTasks in-process); `main.py:181,726` (status); `main.py:250-287` `MeetingDetail` chỉ hiện "processing" và **không render** transcript/report/retry khi status processing/uploaded; `main.py:369-390` chỉ có `retry-insights`, không có `retry-transcription`.
- Bằng chứng: E1 — id 15 `processing` từ 2026-12-21, `updated_at ≈ created_at`; không có startup recovery nào trong code; `LIVE_SESSIONS` cũng in-memory, `_prune_expired_sessions` chỉ chạy khi tạo session mới (`main.py:49-75,469-497`).
- Tác động: user mất báo cáo cuối cùng, record không hoàn chỉnh; restart server/browser giữa chừng là mất task. Record 15 hiện **không có audio** và UI không có nút retry vì đang ở nhánh processing.
- Fix Phase 1: startup recovery (`status in uploaded/processing`): có audio file → requeue `process_transcription`; chỉ có text → re-run finalize/insights; không có gì → `failed` kèm message rõ. Thêm `POST /api/transcriptions/{id}/retry-transcription`; UI hiển thị transcript + nút retry ngay cả khi processing/failed; Phase 2 chuyển sang job bền + watchdog.

**F04 — Ghi âm phụ thuộc Web Speech API và không được lưu bền trong lúc ghi**
- Vị trí: `frontend_v2/src/app/page.js:219-224` (không có `SpeechRecognition` → return, không record); `227-246` (MediaRecorder chunks trong RAM); `301-319` (chỉ lưu **text** draft vào localStorage mỗi 5s, không lưu audio); `371-379` (có blob → upload; lỗi là mất blob).
- Bằng chứng: code path trên; record 15 là "Restored Recording" từ draft text, không có audio (`original_audio_path=NULL`).
- Tác động: đóng tab/app, crash, hết pin, sleep/lock → mất audio; offline/WebView2 không có SpeechRecognition → không ghi âm được dù MediaRecorder vẫn hoạt động; Web Speech của Google cần internet.
- Fix Phase 1: tách record khỏi SpeechRecognition (luôn cho record; caption chỉ optional); bật wake lock + `beforeunload` cảnh báo; khi upload lỗi giữ blob (IndexedDB) + nút retry; Phase 2: gửi chunk lên server liên tục qua `/ws/live/{session_id}` để audio nằm trên đĩa ngay.

**F05 — STT 100% phụ thuộc Groq cloud, không có fallback/local, không retry-transcription**
- Vị trí: `backend/stt_service.py:46-55,185-194` (một model duy nhất từ `OPENAI_TRANSCRIPTION_MODEL`, mặc định `whisper-large-v3-turbo`); `115-143` (3 lần thử, sleep 1s/2s); `197-244` (chunk chạy tuần tự, 1 chunk lỗi → fail toàn bộ, không checkpoint).
- Rủi ro cụ thể khi "hết whisper model":
  - Hết credit/quota/429 rate limit → không transcribe được;
  - Groq deprecate/đổi tên model hoặc API key bị rotate/revoke → lỗi 100%;
  - Mất mạng / firewall → lỗi 100%;
  - Chunk lỗi giữa meeting dài → mất toàn bộ transcript của meeting đó (với upload không có audio fallback; audio chỉ còn trên đĩa nếu upload đã lưu thành công, nhưng không có endpoint/UI retry).
- Điểm tích cực: máy đã có `faster-whisper 1.2.1` + CUDA 1 device + cache `faster-whisper-base` (~296MB) → có thể làm local fallback ngay (Phase 3), cần benchmark tiếng Việt với `small`/`medium`.
- Fix Phase 3: provider chain Groq → local faster-whisper; checkpoint từng chunk; giữ audio khi lỗi; health báo provider readiness; retry API/UI.

**F06 — Split-brain dữ liệu: mở bản desktop sẽ không thấy 15 record hiện có**
- Vị trí: `backend/database.py:6` (`sqlite:///./database.db` theo CWD); `launcher.py:20,44-64,105-141` (luôn override `DATABASE_URL`, `AUDIO_STORAGE_PATH` sang `%LOCALAPPDATA%\LaxisAssistant`); `backend/.env` cũng không có đường dẫn tuyệt đối.
- Bằng chứng: E1–E3, E9. `Laxis.exe` chưa có; `run_app.bat` dùng launcher nên sẽ trỏ DB LocalAppData rỗng → list rỗng dù `backend/database.db` có 15 record.
- Hệ quả: "data đi đâu" — data đang ở `backend/database.db`, nhưng app one-click không đọc file đó; không có migration/backup.
- Fix Phase 4 (hoặc sớm hơn ở Phase 1 nếu muốn dùng ngay): một `DATA_DIR` chuẩn (`LAXIS_DATA_DIR` env > `%LOCALAPPDATA%\LaxisAssistant`), migrate 15 record bằng script có backup + dry-run; backup SQLite online; không xóa DB cũ.

### 🟠 P1 — Tin cậy / hoàn chỉnh record

**F07 — `duration_seconds` không lấy từ audio thực tế; quota sai**
- `audio_service.process_audio_for_transcription()` có duration (`audio_service.py:129`) nhưng `process_transcription` không ghi lại (`main.py:156-184`); upload không gửi duration → `None`; `/api/usage` cộng `duration_seconds` (`main.py:287-295`).
- Fix: set `item.duration_seconds = round(actual_duration)` sau khi ffprobe/transcribe; fallback về thời gian ghi.

**F08 — Chunking meeting dài: offset drift, all-or-nothing, không resume**
- `audio_service.py:58-108`: split bằng `ffmpeg -ss/-t ... -c copy` (MP3 copy có thể cắt lệch frame), `offset` cộng `this_chunk_len` lý thuyết chứ không phải duration thực của chunk (`current_offset += this_chunk_len` dòng 104) → tích lũy drift timestamp; `stt_service.py:204-221` 1 chunk lỗi → toàn bộ throw; chỉ chạy khi file >20MB (~>83 phút ở 32kbps).
- Fix Phase 3: split bằng re-encode chính xác (hoặc `-f segment` + ffprobe từng chunk), cộng offset theo duration thực; lưu progress từng chunk vào sidecar/DB để resume; có thể chunk theo VAD/overlap.

**F09 — `MeetingDetail` không cho xem/retry record `processing`/`failed` đúng cách**
- `MeetingDetail.js:250-287`: khi status processing/uploaded → chỉ render `<p>processing</p>`, không render report/transcript/insights error/retry; `retry-insights` chỉ gọi được khi đã completed (và chỉ có insights, không retry transcription).
- Fix: tách trạng thái pipeline; luôn cho xem transcript nếu đã có `transcribed_text/segments`; banner tiến trình + nút retry-transcription/retry-insights; poll dừng khi terminal state (`completed`/`failed`).

**F10 — Nhánh chết & hành vi ghi âm còn lỗi**
- `page.js:407-413`: nhánh attach audio sau `/api/web-speech-finalize` **không bao giờ chạy** vì trước đó `if (audioBlob) { ... return; }` (373-379) đã return khi có blob. Nếu không có blob thì `audioBlob` null nên điều kiện cũng false.
- `page.js:297`: `recognition.start()` không có try/catch; nếu throw, MediaRecorder đã start nhưng UI không vào trạng thái recording/timer → micro vẫn ghi ngầm, không có nút stop.
- `page.js:374`: duration truyền `recordingTime` (state) thay vì tính từ `recordingStartTimeRef` → lệch khi lag/re-render.
- `VoiceKeyboardView.js:35`: `recognition.lang = formLang === 'vi' ? ... : 'en-US'`, nhưng `page.js:30` luôn truyền `formLang = 'auto'` → voice keyboard luôn nhận tiếng Anh; `stopDictation` không flush `interim` → mất câu đang nói.
- `/api/live-sessions` + `/ws/live/{id}` (`main.py:469-693`): backend có nhưng frontend không dùng. Phần chia window >20MB (`main.py:595-648`) ghép `header_bytes` + slice byte giữa file WebM → không phải WebM hợp lệ, dễ lỗi với recording dài; cần bỏ cách này khi làm Phase 2.
- Fix: gộp logic record về 1 luồng, xoá dead branch, xử lý lỗi start(), tính duration từ timestamp, sửa VoiceKeyboard, dọn/hoàn thiện WS theo Phase 2.

**F11 — Health check & preflight không có tác dụng**
- `main.py:193-195` `/health` luôn `status: ok`, chỉ trả `stt_configured` bool; frontend không gọi `/health` (không có preflight). Thiếu key/không có mạng chỉ phát hiện sau khi đã ghi âm xong.
- Fix Phase 1/3: health trả chi tiết provider (không lộ secret): `groq_configured`, `local_model_available`, `local_model_name`, `data_dir_writable`; UI banner nếu không có provider khả dụng (vẫn cho record, lưu audio, chờ retry).

**F12 — Xóa cứng & không có backup**
- `main.py:355-367`: DELETE xóa file audio + row DB ngay; `attach_audio` (`328-353`) thay `original_audio_path` mà không xóa file cũ (orphan) và không trigger transcribe lại.
- Không có backup SQLite/audio; SQLite đang dùng WAL (`database.py:17-19`) nên copy file `.db` đơn thuần khi đang chạy có thể mất dữ liệu trong `-wal`.
- Fix Phase 4: `sqlite3.Connection.backup()` trước migration/định kỳ; giữ N bản backup; verify `PRAGMA integrity_check`; chuyển audio khi xóa vào `trash/` hoặc ít nhất backup DB trước; thêm test restore.

**F13 — Đóng gói/one-click chưa được xác minh**
- `build_exe.ps1:12-24` tạo `.venv` và cài requirements; E8 cho thấy `.venv` chưa có `fastapi`; E9 không có `Laxis.exe`/`.build-exe`. `run_app.bat` gọi `pythonw launcher.py` (system Python có đủ deps hiện tại → có thể chạy), nhưng launcher trỏ DB LocalAppData rỗng (F06) và khởi động `next dev` (chậm, cần npm/node).
- Fix Phase 0/4: chốt 1 đường chạy chính (khuyến nghị trước mắt `run_app.bat` + system Python, sau khi core ổn mới build exe); nếu build exe: cập nhật requirements/đường dẫn dữ liệu, không nhồi torch/faster-whisper vào exe (quá lớn) mà dùng model ngoài; test vòng đời process khi đóng cửa sổ.

### 🟡 P2 — Chất lượng / bảo trì

- **F14** `serialize()` `json.loads(item.meeting_minute ...)` không try/except (`main.py:101`) → 1 record lỗi JSON làm 500 cả list/detail. Bọc try như các field khác.
- **F15** `PATCH /api/transcriptions/{id}` cập nhật `action_items` (`main.py:399-402`) nhưng không đồng bộ bảng `tasks` → Tasks view lệch với report; khi rename speaker có sync tasks nhưng bỏ qua `deliverable`/field khác.
- **F16** `rename_speaker` nuốt exception của action_items/meeting_minute (`main.py:434-458`); `transcribe_audio_file`/diarization lỗi được log nhưng không lưu cảnh báo vào record (chỉ insights failure có error_message).
- **F17** `transcribe_audio_file` trả `language` chỉ lấy từ chunk đầu (`stt_service.py:225-236`); meeting song ngữ có thể detect sai; `detect_language` heuristic đơn giản.
- **F18** Tài liệu stale: `README.md` mô tả luồng WebSocket live như đang dùng (thực tế không), `MAX_UPLOAD_BYTES` README 262144000 vs `.env.example` 26214400 vs code default 500MB; `MASTER_PLAN_*.md` line refs cũ (ví dụ nói lỗi finalize bị ẩn — code hiện đã có banner lỗi toàn cục `page.js:526-531`, finalize đã trả 202). Cần cập nhật sau khi sửa.
- **F19** Privacy: audio + transcript gửi Groq cloud; live captions gửi Google Web Speech; draft transcript lưu `localStorage` dạng plain text. Cần thông báo cho user & ưu tiên local STT; không đưa `.env`/audio ra ngoài khi test.
- **F20** `next.config.mjs` / Next 16.4 + React 19.3 có cảnh báo bảo mật dependency từ trước (ghi trong master plan cũ); không chặn core nhưng nên xử lý ở Phase 5 sau khi có test.
- **F21** `LIVE_SESSIONS` không persist, giới hạn TTL 6h tính từ lúc tạo (`main.py:36,70-75`) không gia hạn theo chunk; meeting dài hơn 6h sẽ bị prune khi có session mới.

---

## 5. MA TRẬN MỤC TIÊU (DEFINITION OF DONE CUỐI CÙNG)

Đây là các tiêu chí nghiệm thu cho **mục tiêu user**: trên laptop này, record audio → transcript → đóng gói record hoàn chỉnh, không thao tác tay; an toàn dữ liệu; chịu được việc Whisper/Groq không khả dụng.

| ID | Tiêu chí | Cách kiểm chứng |
|---|---|---|
| G1 | Bấm Record trên laptop (mic thật) → audio được ghi xuống đĩa **trong lúc đang ghi** (file tăng dần), không chỉ nằm RAM | Kiểm tra file trong `DATA_DIR/audio/...` khi đang record; kill browser giữa chừng → file vẫn còn |
| G2 | Bấm Stop → tự động transcribe → diarize → insights → tasks → record `completed`; không cần bấm gì thêm | API/DB row có `transcribed_text`, `segments`, `summary`, `action_items`, `meeting_minute`, `original_audio_path` tồn tại; UI tự cập nhật |
| G3 | Record hiển thị đầy đủ trong list + detail + transcript + report + minute/docx + tasks; không crash | Mở record có action_items; `Report` render; export docx/txt/json thành công |
| G4 | Data tập trung 1 nơi, có backup; 15 record cũ được migrate và hiển thị | DB canonical có đủ 15 record cũ (id 15 được phục hồi/đánh dấu rõ); backup integrity_check ok |
| G5 | Groq lỗi/hết quota/mất mạng/model bị bỏ → local STT tự động xử lý (faster-whisper GPU nếu có CUDA → CPU → Zipformer-vi CPU offline); nếu tất cả lỗi → audio vẫn còn + retry được | Tắt mạng/set key sai → record vẫn ra transcript local; `STT_PROVIDER_ORDER=local_zipformer` vẫn chạy offline; set tất cả provider lỗi → record failed có audio + nút retry; sửa lỗi → retry → completed |
| G6 | Crash/kill backend hoặc app giữa record/processing → khởi động lại tự phục hồi, không kẹt `processing` | Kill server khi đang transcribe → restart → job chạy lại hoặc failed có retry; không row nào processing vô hạn |
| G7 | Test tự động + lint + build/launch pass; 1-click mở app được và dữ liệu đúng chỗ | `pytest`, eslint, Playwright/record E2E (fake mic), `run_app.bat`/EXE |
| G8 (Rev 2) | Local STT tận dụng GPU RTX 3050 4GB khi khả dụng, có benchmark thực tế; không OOM; fallback CPU/Zipformer mượt khi không GPU | `scripts/benchmark_stt.py` + `reports/benchmark-gpu.md`; test CUDA ẩn (`CUDA_VISIBLE_DEVICES=""`) vẫn completed |
| G9 (Rev 2 — Phase 6) | Frontend TS/TSX strict + redesign đẹp; backend Node.js parity; `Laxis-Setup-<version>.exe` cài per-user trên Windows sạch không cần Python/Node/FFmpeg; first-run wizard + auto-update khung | `tsc --noEmit`, `npm run build`, Vitest, Playwright; cài thử installer trên máy/laptop sạch, record 30s → completed; migrate giữ 15 record |

---

## 6. KẾ HOẠCH PHASE-BY-PHASE (FILE-BY-FILE CHO CODEX)

> **Quy tắc chung cho Codex (áp dụng mọi phase):**
> - Không sửa/xóa dữ liệu thật (`backend/database.db`, `backend/data/audio`, `.env`) khi chưa backup; không in giá trị `.env` ra log/chat.
> - Repo cha đang có nhiều thay đổi untracked không liên quan (`git status` rất lớn) → **không commit/push gì vào repo cha**, chỉ sửa trong thư mục `speech to text`; giữ diff nhỏ.
> - Không xóa record cũ (đặc biệt id 15); mọi migration phải idempotent + có dry-run + backup.
> - Mỗi phase kết thúc phải ghi lại command + output thực tế làm bằng chứng; không tuyên bố PASS nếu không chạy.
> - Sau mỗi phase: cập nhật lại file này (mục trạng thái phase) hoặc tạo `reports/verification-<phase>.md`.

### Phase 0 — An toàn dữ liệu & baseline (không đổi feature) — 15–30 phút

**Mục tiêu:** có bản backup phục hồi được trước khi sửa code/DB; ghi baseline lỗi hiện tại.

**Files:**
- (không sửa source)
- Tạo `backups/` (hoặc `tmp/backups/` — không commit) và script backup tạm; ghi log.

**Việc cần làm:**
1. Backup `backend/database.db` bằng Python `sqlite3` online backup (không copy tay khi có `-wal`): mở source read-only + `conn.backup(dst)`; copy cả `database.db-wal`/`-shm` nếu có sau khi backup; ghi `PRAGMA integrity_check`; lưu hash SHA-256.
2. Ghi nhận baseline: `python -m pytest` (nếu chưa có test → báo none), `npx eslint src --rule "no-undef:error"`, snapshot DB counts, danh sách file audio.
3. Xác nhận không có process nào chiếm port 8000/3000 trước khi test.

**Acceptance:**
- Backup file tồn tại, `PRAGMA integrity_check` = `ok`, số row `transcriptions` = 15, `tasks` = 22 (khớp DB gốc).
- Restore thử vào thư mục tạm mở được và đếm đúng row.

**Codex prompt:**
```text
Làm Phase 0 trong SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md. Chỉ backup backend/database.db (kèm -wal/-shm nếu có) bằng sqlite3 backup API vào backups/, ghi integrity_check + sha256 + baseline counts. Không sửa source, không xóa gì, không commit.
```

---

### Phase 1 — Cứu luồng cốt lõi: Record → Transcript → Record hoàn chỉnh — 1–2 ngày

**Mục tiêu:** một bản ghi âm thật trên Chrome/Edge (và WebView2 nếu chạy được) đi hết pipeline không lỗi; record kẹt được phục hồi; UI không crash; có retry; có test tự động.

**Files:**
- `backend/main.py`
- `backend/audio_service.py` (chỉ thêm validate/ffprobe duration nếu cần; không refactor lớn)
- `backend/database.py` (chỉ thêm cột nếu cần cho pipeline stage; giữ lightweight migration)
- `frontend_v2/src/app/page.js`
- `frontend_v2/src/components/Report.js`
- `frontend_v2/src/components/MeetingDetail.js`
- `frontend_v2/src/components/VoiceKeyboardView.js`
- `frontend_v2/src/app/layout.js` hoặc component mới `frontend_v2/src/components/ErrorBoundary.js` (wrap children)
- `frontend_v2/src/lib/api.js` (hiển thị detail lỗi 422 dạng array tốt hơn)
- Tạo `backend/tests/test_api.py` (+ `backend/tests/__init__.py`), `frontend_v2/src/components/__tests__` nếu có test runner (hoặc dùng Playwright Python ở Phase 5)

**Việc cần làm (chi tiết):**

1. **MIME & upload (`main.py`)**
   - Thêm `_normalize_audio_type(filename, content_type)`:
     - `base = (content_type or '').split(';')[0].strip().lower()`
     - map `audio/mp3 → audio/mpeg`, `audio/x-m4a → audio/mp4`, chấp nhận `base in ALLOWED_TYPES`
     - nếu `base` rỗng/`application/octet-stream`: suy ra từ extension (`.webm→audio/webm`, `.mp3→audio/mpeg`, `.wav→audio/wav`, `.m4a/.mp4→audio/mp4`, `.ogg/.oga→audio/ogg`)
     - nếu không xác định được → 415 với message liệt kê loại hỗ trợ.
   - Áp dụng ở `upload_audio` (`main.py:213-217`) và `attach_audio` (`334-338`).
   - Sau khi lưu file, xác thực bằng `ffprobe` (dùng `audio_service.get_audio_duration` hoặc helper mới `probe_audio(path)`); nếu ffprobe fail → xóa file tạm, trả 422 "Invalid audio file" (đừng để pipeline chạy rồi fail sau 202).
   - Lưu ý test cô lập dùng bytes giả sẽ fail ffprobe → trong test dùng file wav sinh bằng ffmpeg hoặc monkeypatch `probe_audio`; không hạ chuẩn production chỉ để test pass.
2. **Duration thật (`main.py`, `audio_service.py`)**
   - Trong `process_transcription`, sau `transcribe_audio_file` (hoặc trước), lấy duration thực từ pipeline/ffprobe và gán `item.duration_seconds` nếu > 0 (fallback thời lượng client gửi).
   - `process_web_speech_finalization` giữ duration client nếu không có audio.
3. **Recovery & retry (`main.py`)**
   - Hàm `recover_incomplete_transcriptions()` gọi trong startup (FastAPI lifespan/on_event startup):
     - `status in ('uploaded','processing')`:
       - `original_audio_path` tồn tại và file > 0 → đặt lại `status='processing'`, `error_message=None`, schedule `process_transcription` (dùng thread/executor hoặc BackgroundTasks của startup; với Phase 1 có thể gọi `asyncio.create_task(asyncio.to_thread(process_transcription, ...))` và giữ reference).
       - không có audio nhưng `transcribed_text` non-empty → chạy `process_web_speech_finalization` logic (diarize nếu cần + insights) để hoàn tất record 15; nếu thành công `status='completed'`; giữ transcript/segments đã có; ghi chú `audio missing (legacy)` vào `error_message`? Nếu set error_message thì UI có thể hiện banner "insights failed"; tốt hơn thêm cột/ghi rõ `audio_missing` hoặc để null nếu thành công; tối thiểu không xóa text.
       - không có cả hai → `status='failed'`, `error_message='Recovered incomplete record: no audio or transcript'`.
     - Không chạy recovery này cho record đang được task khác xử lý trong cùng process (dùng set `ACTIVE_JOBS` id) để tránh double-run.
   - Thêm `POST /api/transcriptions/{id}/retry-transcription`:
     - 404 nếu không có record; 422 nếu không có audio hợp lệ trên đĩa; nếu đang processing → 409;
     - reset status `processing`, xóa error, schedule `process_transcription`; trả 202 serialize.
   - `retry-insights`: cho phép khi status bất kỳ miễn có text; sau khi thành công set `completed` nếu có transcript (hiện đã vậy); đảm bảo idempotent.
4. **Sửa UI crash & hiển thị trạng thái (`Report.js`, `MeetingDetail.js`, `page.js`)**
   - `Report.js:163-167`: `actionItems.map((act, idx) => ...)`; rà soát tất cả map key còn lại.
   - `MeetingDetail.js:132`: `const trimmed = String(questionOverride ?? '').trim();` hoặc truyền state `question`.
   - `MeetingDetail.js:250-287`: bỏ nhánh ẩn toàn bộ khi processing:
     - Nếu `status` là processing/uploaded: hiển thị banner tiến trình + vẫn render tabs nếu có `transcribed_text`/`segments`/`summary` (phần nào có thì hiện); transcript drawer luôn mở được khi có segments/text.
     - Nếu `status === 'failed'`: banner lỗi + nút "Thử lại transcription" (nếu `audio_url`) gọi `POST .../retry-transcription`, polling tiếp; nếu có transcript + lỗi insights → nút retry-insights như hiện tại.
     - Khi poll thấy `completed`/`failed` → dừng poll (hiện đã dừng), refresh list.
   - Thêm `ErrorBoundary` bọc `<main>` (hoặc root) hiển thị lỗi + nút reload, không trắng trang.
   - `api.js`: nếu `detail` là array (FastAPI 422) thì join message thành chuỗi dễ đọc.
5. **Sửa luồng ghi âm Phase 1 (`page.js`)**
   - Chọn mime tường minh:
     ```js
     const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
     const mime = MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported?.(m));
     const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
     ```
     (không bắt buộc nếu backend đã normalize, nhưng nên làm để ổn định.)
   - `stopMediaCapture`: giữ thứ tự `recorder.stop()` → trong `onstop` mới stop tracks (hiện đã đúng ở `page.js:322-343`, kiểm tra lại không regress).
   - Tách record khỏi SpeechRecognition:
     - Luôn `getUserMedia` + `MediaRecorder` trước;
     - Nếu `SpeechRecognition` không có: không return lỗi; đặt cờ `captionsUnavailable`, vẫn record bình thường, hiển thị ghi chú nhỏ "Live captions không khả dụng — audio vẫn đang được ghi".
     - `recognition.start()` bọc try/catch; nếu lỗi → tắt recognition, tiếp tục record.
   - `interimRef` (useRef) cập nhật trong `onresult`; khi stop đọc `interimRef.current` (không phụ thuộc closure state) và flush vào transcript draft; `onresult` sau khi stop không ghi thêm (cờ `stopRequestedRef`).
   - Duration: `submitAudio(audioBlob, 'live-recording.webm', Math.max(1, Math.round((Date.now() - recordingStartTimeRef.current)/1000)))`; không dùng `recordingTime` state.
   - Xóa dead branch `page.js:407-413`; nếu có blob luôn đi `submitAudio`; nếu `submitAudio` fail: giữ draft + hiển thị lỗi, gợi ý khôi phục; (Phase 2 sẽ có IndexedDB/WS).
   - Thêm `beforeunload` cảnh báo khi `recordingRef.current`; dùng `navigator.wakeLock.request('screen')` khi record, release khi stop (try/catch nếu không hỗ trợ).
6. **VoiceKeyboardView.js**
   - `recognition.lang`: dùng `(navigator.language || 'en-US').toLowerCase().startsWith('vi') ? 'vi-VN' : 'en-US'` giống `page.js:259-260` (không dựa vào `formLang` đang là `auto`).
   - Trước khi lưu: flush `interim` vào `finalTextRef`; `stopDictation` cũng flush; clear interval/state đúng; disable nút khi saving.
7. **Tests Phase 1 (`backend/tests/test_api.py`)**
   - Dùng temp `DATABASE_URL`/`AUDIO_STORAGE_PATH` (env trước khi import `main`) để không chạm DB thật.
   - Test A: upload `audio/webm;codecs=opus` với file wav/webm hợp lệ (sinh bằng ffmpeg trong test hoặc fixture) + monkeypatch `transcribe_audio_file` trả text/segments giả → 202 → poll/đợi background → status completed, audio file tồn tại, duration > 0.
   - Test B: upload `audio/mp3` hợp lệ → không 415.
   - Test C: `retry-transcription` trên record failed có audio → 202 → completed; trên record không audio → 422.
   - Test D: tạo row `processing` có `transcribed_text` (mô phỏng id 15), gọi `recover_incomplete_transcriptions()` với monkeypatch `generate_insights` trả dữ liệu giả → status completed; tạo row `processing` không audio/text → failed.
   - Test E: `Report.js` không crash: có thể kiểm tra bằng Playwright ở Phase 5; tối thiểu eslint `no-undef` = 0.

**Acceptance (phải chạy thật, ghi output):**
- `python -m pytest backend/tests -q` → pass toàn bộ.
- `cd frontend_v2 && npx eslint src --rule "no-undef:error"` → 0 error `no-undef` (các rule hooks còn lại ghi nhận, không bắt buộc sửa hết ở phase này).
- Chạy app bằng `run_app.bat` hoặc dev (`start-dev.ps1`): record thử 20–30 giây bằng micro (hoặc Playwright fake media) → STOP → không còn 415; record xuất hiện trong list; DB row `completed`; `original_audio_path` không NULL và file tồn tại; mở detail thấy Overview/Action Items/Topics; export docx/txt/json chạy được.
- Khởi động lại backend → record id 15 không còn kẹt `processing` (được xử lý thành `completed` với insights hoặc `failed` rõ ràng; nếu thành completed phải xem được report; không xóa transcript/segments).
- Backup trước khi test DB thật; test xong ghi lại kết quả + id record thử nghiệm (có thể xóa record test sau khi xác nhận, nhưng phải báo user).

**Codex prompt:**
```text
Thực hiện Phase 1 trong SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md (workspace C:\Users\Acer\Desktop\My carrer\speech to text).
Đọc kỹ F01, F02, F03, F04, F07, F09, F10 và toàn bộ Phase 1. Sửa đúng các file đã liệt kê, thêm backend/tests/test_api.py. Không chạm DB/audio thật khi test (dùng temp env), không xóa record id 15, không commit/push repo cha. Chạy pytest + eslint + (nếu chạy được) E2E record 20-30s; dán command + output thực tế vào reports/verification-phase1.md.
```

---

### Phase 2 — Ghi âm bền vững (server-side streaming, chống mất audio) — 2–4 ngày

**Mục tiêu:** audio được ghi xuống đĩa liên tục trong lúc ghi âm, không phụ thuộc RAM trình duyệt; browser/app/backend crash vẫn giữ được audio và tự phục hồi; stop → tự động hoàn tất record.

**Files:**
- `backend/main.py` (hoặc tách `backend/live_service.py` — giữ `main.py` gọn)
- `backend/database.py` (thêm cột/table cho session + pipeline stage + migration)
- `backend/stt_service.py` (chỉ đảm bảo finalize dùng `transcribe_audio_file` bình thường, bỏ đường cắt byte thủ công nếu dùng)
- `frontend_v2/src/app/page.js`
- `frontend_v2/src/components/NewRecordingModal.js` / `LiveCaptions.js` (hiển thị trạng thái "đang lưu server"/lỗi kết nối, tuỳ nhu cầu)
- `frontend_v2/src/lib/api.js` (thêm helper tạo WS URL từ API base)

**Việc cần làm:**

1. **Backend — session & ghi chunk bền**
   - Dùng lại `/api/live-sessions` + `/ws/live/{session_id}` nhưng sửa để:
     - Tạo session tạo record row `status='recording'` (thêm vào DB; giữ `template`, participants, language).
     - Lưu metadata session vào bảng `live_sessions` (session_id PK, meeting_id, language, source, participants, template, started_at, last_sequence, audio_path, total_bytes, status) — persist lại mỗi lần nhận chunk (hoặc tối thiểu khi tạo + mỗi 5s + stop); để restart vẫn biết session nào đang dở.
     - Khi nhận binary chunk: kiểm tra sequence (duplicate → ignore/ack lại; gap → error recoverable, vẫn append/đánh dấu gap vào manifest), append vào `DATA_DIR/audio/<meeting_id>/recording.webm` (hoặc `live_{session_id}.webm`), cập nhật manifest JSONL `[seq, offset, bytes]`, ghi `audio_path`, `total_bytes`, `last_sequence` vào DB; ack ngay từng chunk. **Không** gọi `transcribe_audio_file` interim mỗi 20s trên đường ghi nếu nó block/làm chậm; nếu muốn live caption thì gọi riêng best-effort và không ảnh hưởng ack/ghi file (hoặc bỏ interim qua Groq để tiết kiệm quota; dùng Web Speech phía client).
     - `stop` event: đóng file, đặt `status='transcribing'`, schedule job nền bền (xem below), trả message `{"type":"finalizing","meeting_id":...}` rồi có thể đóng WS; UI poll `/api/transcriptions/{id}` để nhận completed/failed.
     - `WebSocketDisconnect` / lỗi socket giữa chừng: **không** abandon; xem file audio đã ghi > 0 → schedule finalize như stop; nếu quá ngắn/0 byte → đánh `failed` có message rõ (hoặc cho retry). Không đặt row về failed khi vẫn còn audio chưa xử lý.
     - TTL session không được cắt record đang dài > 6h: gia hạn `last_activity` theo chunk; prune session đã đóng.
   - **Finalize dùng đường chuẩn:** `_transcribe_full_recording` bỏ hoàn toàn đoạn ghép `header_bytes` + slice byte (`main.py:595-648`); gọi `transcribe_audio_file(path)` cho cả file (hàm này đã tự ffmpeg compress + split chính xác). Với file WebM bị đứt do crash, thử `ffmpeg -fflags +genpts -i recording.webm -c copy repaired.webm` hoặc để ffmpeg đọc trực tiếp; nếu không đọc được → record `failed` nhưng giữ file gốc + thông báo.
   - **Job bền (không dùng BackgroundTasks cho việc dài):**
     - Thêm cột `pipeline_stage` / `job_state` (`queued`, `running`, `done`, `failed`), `job_attempts`, `job_error`, `updated_at` (đã có). Có thể dùng chính `status` + `pipeline_stage`.
     - Worker đơn giản trong process: một `asyncio.Task` chạy vòng lặp mỗi 1–2s query DB các record cần xử lý (`status in ('uploaded','queued','transcribing')` và `pipeline_stage != 'running'` hoặc stale > timeout), claim bằng UPDATE atomic (SQLite `BEGIN IMMEDIATE` hoặc `WHERE job_state='queued'`). Chạy `process_transcription`/finalize trong thread (`asyncio.to_thread`) để không block event loop; set `job_state`/`pipeline_stage` + heartbeat `updated_at` giữa các bước/chunk.
     - Startup: worker tự nhặt record `uploaded`/`queued`/`transcribing` còn dở → resume; record `recording` bị bỏ dở (app tắt đột ngột) mà file audio > 0 → đưa vào queue finalize; không có audio → failed rõ ràng.
     - Watchdog: record `running` nhưng `updated_at` quá 15 phút (hoặc quá `job_timeout`) → reset về queued tối đa N lần (`job_attempts`), sau N → failed có retry; không kẹt vô hạn.
     - Vì là app 1 người dùng, 1 worker tuần tự là đủ (YAGNI, không cần Celery/Redis).
2. **Frontend — record qua WS + fallback an toàn**
   - `startWebSpeech` (đổi tên logic record):
     - `getUserMedia` (giữ constraints hiện tại) → `POST /api/live-sessions` (kèm language/template/participants/title) → nhận `{session_id, meeting_id}` → mở `new WebSocket(wsUrl(`/ws/live/${session_id}`))` (ws URL derive từ `API`, thay http→ws).
     - Chờ `ready` rồi start `MediaRecorder(stream, {mimeType})` với `start(2000)` (2s/chunk).
     - `ondataavailable`: nếu WS đang mở → gửi text frame `{"type":"audio","sequence":seq}` rồi binary frame `await blob.arrayBuffer()` (WebSocket gửi theo thứ tự; nếu muốn chắc chắn dùng buffer queue + gửi tuần tự); nếu WS chưa mở/lỗi → đẩy chunk vào buffer tạm/IndexedDB.
     - `onstop`: flush chunk cuối (chờ `onstop`), gửi `{"type":"stop"}`, chờ `finalizing`/đóng WS; set `meeting` = record `meeting_id`; poll meeting tới completed/failed; refresh list. Nếu WS không khả dụng/không kết nối được → fallback luồng REST hiện tại (`submitAudio` blob) + lưu blob vào IndexedDB `stt_pending_recordings` để retry khi lỗi.
     - Nếu mất kết nối WS giữa chừng: hiển thị cảnh báo; thử reconnect + gửi tiếp từ sequence kế tiếp (server có hỗ trợ gap/dup); nếu không reconnect được → vẫn có chunk đã tới server; gửi stop/để server tự finalize khi timeout; giữ buffer IndexedDB để upload bù (khuyến khích: fallback upload toàn bộ blob lên record meeting_id qua endpoint mới hoặc retry).
     - Live captions: Web Speech vẫn optional; nếu có kết quả thì cập nhật UI; không dùng text này làm nguồn ghi DB (trừ khi fallback không có audio); `interimRef` flush cuối.
   - Bỏ phần `attach_audio` chết; `NewRecordingModal` có thể báo "Recording lưu trực tiếp lên máy" khi WS ready.
   - Wake lock + beforeunload giữ từ Phase 1.
3. **Tests Phase 2**
   - `backend/tests/test_live_ws.py`: dùng `TestClient.websocket_connect("/ws/live/{id}")`:
     - tạo session, gửi text `{"type":"audio","sequence":0}` + bytes giả (hoặc file webm nhỏ) → assert ack, file tăng size, DB session cập nhật; gửi duplicate seq → bỏ qua/ack status; gửi stop → job chạy (monkeypatch transcribe) → record completed có audio path.
     - test disconnect giữa chừng → finalize được schedule / restart recovery từ DB + file → completed hoặc failed có retry, không kẹt processing.
     - test startup recovery: tạo DB row `status='recording'` + file audio → khởi động worker/recovery → xử lý xong.
   - E2E Playwright Python (fake mic): mở app → click Record → đợi 5–10s → kiểm tra file audio trên đĩa tăng size trong lúc vẫn đang record → Stop → poll record completed; đóng browser giữa record → mở lại app → record được phục hồi (transcript sinh từ audio đã lưu).
   - Test sleep/lock: tạm thời khó tự động; ghi vào checklist thủ công.

**Acceptance:**
- Trong lúc record 10s, file `DATA_DIR/audio/<id>/recording.webm` tồn tại và tăng kích thước dù chưa bấm Stop.
- Kill tab/browser giữa chừng → mở lại app sau vài giây → record không mất audio; worker tự transcribe hoặc có nút retry từ audio; không quá 15 phút kẹt `processing`.
- Stop → record hoàn tất tự động (transcript + report + tasks) không thao tác thêm.
- Không còn dùng BackgroundTasks cho pipeline dài; restart backend giữa transcribe → job tiếp tục.

**Codex prompt:**
```text
Thực hiện Phase 2 trong SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md. Chuyển luồng ghi âm sang WebSocket /ws/live/{session_id} (backend đã có khung), persist session + chunk xuống DATA_DIR và DB, thêm worker DB-based + startup recovery + watchdog, bỏ cách cắt byte WebM thủ công. Cập nhật frontend page.js dùng WS + fallback IndexedDB/REST, giữ live captions optional. Viết backend/tests/test_live_ws.py + E2E Playwright fake mic nếu chạy được. Không xóa record cũ; backup trước khi test DB thật. Ghi evidence vào reports/verification-phase2.md.
```

---

### Phase 3 — STT chống rủi ro "hết Whisper model": Groq → local GPU faster-whisper → local Zipformer CPU (REV 2: tối ưu GPU) — 2–4 ngày

**Mục tiêu:** không còn single point of failure. Khi Groq hết quota/mất mạng/model bị bỏ hoặc key sai, hệ thống tự dùng local STT trên laptop; **tối ưu GPU RTX 3050 4GB** cho faster-whisper (`small`/`base`, CUDA `int8_float16`) và luôn có **Zipformer-vi-30M int8 CPU** (non-Whisper, ~32MB, offline) làm fallback nhẹ; nếu tất cả provider lỗi, record giữ audio và retry được; chunk dài resume được.

**Files:**
- Tạo `backend/stt_providers.py`: `GroqWhisperProvider`, `LocalFasterWhisperProvider`, `LocalZipformerProvider`
- Tạo `backend/requirements-stt-local.txt`: pin `faster-whisper==1.2.1`, `sherpa-onnx==1.13.2`; optional CUDA wheels (`nvidia-cublas-cu12`, `nvidia-cudnn-cu12`) — kiểm tra tương thích Python 3.13/Windows trước khi pin; **không nhồi vào PyInstaller exe**
- `backend/stt_service.py`
- `backend/audio_service.py`
- `backend/main.py` (health + retry + config)
- `backend/database.py` (cột `provider_used`, `device_used`, `pipeline_stage`/`job_error` nếu chưa có)
- Tạo `scripts/download_local_model.py`, `scripts/benchmark_stt.py`
- `frontend_v2/src/components/MeetingDetail.js`, `MeetingList.js`, `Sidebar.js` (hiển thị provider/device/retry)
- `backend/.env.example`, `.gitignore` (`models/`, `backups/`, `reports/benchmark-gpu.md` có thể commit vì chỉ là số liệu)
- `backend/tests/test_stt_providers.py`, `backend/tests/test_audio_chunking.py`

**Việc cần làm:**

1. **Provider abstraction (`backend/stt_providers.py`)**
   - Interface chung: `async def transcribe_chunk(path, *, language, prompt, vocabulary_hint) -> {text, segments, language, provider, device}`; thêm `is_available()` và `warmup()` cho health.
   - `GroqWhisperProvider`:
     - Đọc `GROQ_API_KEY`/`OPENAI_API_KEY`, `GROQ_BASE_URL`, `OPENAI_TIMEOUT_SECONDS`.
     - Model chain từ env `STT_GROQ_MODELS` mặc định `whisper-large-v3-turbo,whisper-large-v3`; nếu model đầu trả 404/model_not_found/decommissioned → thử model kế; 429/503 → đọc `Retry-After` nếu có, exponential backoff có jitter, tối đa `STT_MAX_RETRIES` (mặc định 3); lỗi 401/403 (key) → fail nhanh, không retry vô ích.
     - Giữ prompt tiếng Việt/Anh như hiện tại, `temperature=0.0`, `response_format=verbose_json`.
   - `LocalFasterWhisperProvider` (**GPU-first**):
     - Lazy import `faster_whisper`; nếu ImportError → provider unavailable với message hướng dẫn cài (`pip install -r backend/requirements-stt-local.txt`), không crash.
     - Cấu hình env:
       - `LOCAL_WHISPER_MODEL=small` (mặc định; `base` đã cache sẵn ~296MB; `medium` chỉ dùng nếu VRAM đủ; `large-v3-turbo` **không khuyến nghị** trên 4GB)
       - `LOCAL_WHISPER_DEVICE=auto` (auto: cuda nếu `ctranslate2.get_cuda_device_count() > 0` **và** khởi tạo CUDA ok, ngược lại cpu)
       - `LOCAL_WHISPER_COMPUTE_TYPE=auto` (CUDA: `int8_float16` mặc định, `float16` nếu đủ VRAM; CPU: `int8`)
       - `LOCAL_WHISPER_BEAM_SIZE=5`, `LOCAL_WHISPER_VAD_FILTER=true`, `LOCAL_WHISPER_CPU_THREADS=6`, `LOCAL_WHISPER_BATCH_SIZE=1`, `LOCAL_WHISPER_NUM_WORKERS=1`
       - `LOCAL_WHISPER_MODEL_DIR` mặc định `DATA_DIR/models`
     - **VRAM RTX 3050 4GB (đo thực tế khi benchmark, không đoán):** chỉ load 1 model GPU tại một thời điểm; `small` int8_float16 ưu tiên; `medium` chỉ thử khi `vram_free` đủ và benchmark ổn định; nếu CUDA init/OOM → bắt exception, log lý do, fallback CPU (cùng provider) rồi mới tới Zipformer. Giải phóng model khi đổi model hoặc idle (tuỳ chọn, không bắt buộc).
     - CUDA runtime: CTranslate2 cần cuBLAS/cuDNN; ưu tiên cài wheels `nvidia-cublas-cu12` + `nvidia-cudnn-cu12` vào env (không phụ thuộc CUDA Toolkit toàn máy) hoặc dùng CUDA có sẵn; kiểm tra bằng script/health. Nếu thiếu DLL → fallback CPU với thông báo rõ.
     - Load model 1 lần (global cache + khóa); chạy `model.transcribe(audio_path, language=vi/en/None, vad_filter=True, beam_size=5, initial_prompt=...)` trong `asyncio.to_thread`; gom segments `{start,end,text}`; language lấy từ `info.language`; prompt vocabulary hint.
     - Model chưa cache: ưu tiên script tải trước để chạy offline; nếu tải online khi chạy → health phân biệt `model_cached` vs `not_downloaded`.
   - `LocalZipformerProvider` (**non-Whisper, CPU, luôn offline**):
     - Dùng `sherpa_onnx` Python (máy đã có 1.13.2) + model **`sherpa-onnx-zipformer-vi-30M-int8-2026-02-09`** (~32MB: `encoder.int8.onnx`, `decoder.onnx`, `joiner.int8.onnx`, `tokens.txt`; nguồn GitHub k2-fsa sherpa-onnx releases; license `CC-BY-NC-ND-4.0` → **chỉ phi thương mại**, nếu thương mại phải chọn model license phù hợp).
     - CPU-only, không chiếm VRAM; RTF docs ~0.011 trên CPU 1 thread (3.74s audio ≈ 0.04s) — rất phù hợp làm fallback offline/nhanh khi không có GPU hoặc Groq lỗi.
     - Long-form: cắt bằng Silero VAD (`silero_vad.onnx`) hoặc chunk 20–30s có overlap nhẹ; trả segments timestamp; output Zipformer thường viết hoa/thiếu dấu câu → ghi rõ trong benchmark/UI; không dùng làm nguồn duy nhất cho biên bản nếu chất lượng thấp hơn.
   - `transcribe_audio_file`:
     - `STT_PROVIDER_ORDER` env mặc định `groq,local_whisper,local_zipformer` (cho phép `local_whisper,local_zipformer,groq`, `local_zipformer`, ...).
     - Với từng chunk: thử provider theo thứ tự; gọi provider tiếp theo khi provider lỗi/không khả dụng/không trả text; ghi lại `provider_used` + `device_used` vào kết quả/DB.
     - **Checkpoint/resume:** sau mỗi chunk thành công ghi sidecar JSON cạnh audio hoặc bảng `transcription_chunks` (meeting_id, chunk_index, offset, text, segments, provider, device); khi retry bỏ qua chunk đã xong; xóa checkpoint khi record completed. Sửa F08 + F05 cho meeting dài.
     - Nếu tất cả provider fail: raise `TranscriptionUnavailable` với message ngắn gọn (provider + lỗi chính, không lộ key); caller (worker Phase 2) giữ audio, set `status='failed'`, `job_error`/`error_message`, cho retry.
2. **Chunking chính xác (`audio_service.py`)**
   - Sửa `split_audio_file`: split bằng re-encode (`ffmpeg -ss <offset> -i input -t <len> -ac 1 -ar 16000 -b:a 32k chunk.mp3` đặt `-ss` sau `-i`; hoặc `-f segment -segment_time 720 -reset_timestamps 1 -c:a libmp3lame -b:a 32k`), sau đó tính `offset` cộng dồn từ duration thực từng chunk (ffprobe) thay vì `this_chunk_len` lý thuyết.
   - Giữ `SAFE_CHUNK_BYTES=20MB`; với 32kbps 16kHz mono thì 20MB ≈ 83 phút; chunk 720s (12 phút) chỉ dùng khi vượt ngưỡng.
   - Thêm test tạo file WAV 30s bằng ffmpeg, split 10s, kiểm tra tổng duration ≈ 30s và offset khớp ±0.5s.
3. **Health & config (`main.py`)**
   - `/health` trả (không gọi mạng, không lộ secret): `{"status":"ok","data_dir_writable":bool,"stt":{"order":[...],"groq_configured":bool,"groq_models":[...],"gpu_available":bool,"gpu_name":str|null,"vram_total_mb":int|null,"vram_free_mb":int|null,"local_whisper":{"installed":bool,"model":"small","model_cached":bool,"device":"cuda"|"cpu","compute_type":"int8_float16"|...},"local_zipformer":{"installed":bool,"model_cached":bool}}}`.
   - Frontend hiển thị badge nhỏ khi local model chưa cache / GPU không khả dụng / Groq chưa cấu hình; **vẫn cho record**.
   - `retry-transcription` dùng worker Phase 2; thêm `POST /api/maintenance/recover`.
4. **Script tải model + benchmark (`scripts/download_local_model.py`, `scripts/benchmark_stt.py`)**
   - `download_local_model.py`: `--provider faster-whisper --model small|base|medium` (HF snapshot vào `LOCAL_WHISPER_MODEL_DIR`, in size + verify files) và `--provider zipformer --model zipformer-vi-30M-int8` (tải tar.bz2 từ GitHub release, giải nén vào `DATA_DIR/models/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09`, kiểm tra đủ 5 file); không commit weights.
   - `benchmark_stt.py`: nhận audio mẫu (30s / 5 phút / file dài nếu có), chạy từng provider/device/compute type, đo load time, transcribe time, RTF, peak VRAM (nvidia-smi hoặc pynvml/torch) + CPU; ghi `reports/benchmark-gpu.md` với số liệu thực tế trên laptop này. Khuyến nghị tối thiểu benchmark `base` (cache sẵn) + `small` (GPU/CPU) + Zipformer CPU.
   - `.env.example` thêm block STT config; README ghi rõ model cache sẵn (`base` ~296MB), cách tải `small`/`medium`, cách chạy GPU/CPU/offline.
5. **UI**
   - `MeetingDetail`: nhãn "Provider: Groq / Local GPU / Local CPU (Zipformer)" từ `provider_used`/`device_used`; trạng thái `failed` + nút retry-transcription.
   - `NewRecordingModal`: nếu `/health` báo không provider nào khả dụng → cảnh báo vàng "Không có STT khả dụng: audio vẫn được lưu, có thể retry sau" nhưng không disable Record.
6. **Tests**
   - `test_stt_providers.py`: monkeypatch Groq raise 429/404 → local provider fake trả text → `transcribe_audio_file` thành công `provider_used=local_whisper`; mock CUDA OOM/init fail → fallback CPU → nếu vẫn fail → `local_zipformer`; tất cả fail → `TranscriptionUnavailable`; checkpoint: chunk 1 fail lần đầu, retry không gọi lại provider cho chunk 0.
   - `test_audio_chunking.py` như trên.
   - Benchmark thực tế trên máy: `python scripts/benchmark_stt.py`; test thủ công/Playwright: `GROQ_API_KEY=invalid` hoặc `STT_PROVIDER_ORDER=local_whisper,local_zipformer` → record 20–30s → transcript tiếng Việt local; sau đó `STT_PROVIDER_ORDER=local_zipformer` → vẫn transcript offline; che CUDA (`CUDA_VISIBLE_DEVICES=""`) → fallback CPU hoạt động.
   - Không in giá trị key/env nhạy cảm trong log/test output.

**Acceptance:**
- Trên laptop này (RTX 3050 4GB): `small` (hoặc `base` nếu chưa tải `small`) chạy CUDA thực tế, có số đo RTF/VRAM ghi trong `reports/benchmark-gpu.md`; mục tiêu RTF < 0.2 trên GPU và không OOM khi chạy liên tiếp ít nhất 5–10 record; nếu `small`/`medium` OOM thì hạ model/compute type tự động và ghi lại.
- Với `STT_PROVIDER_ORDER=local_whisper,local_zipformer` hoặc Groq key sai/mất mạng: record `completed`, có transcript tiếng Việt; với `local_zipformer` thuần (không GPU): vẫn completed, không cần mạng.
- Với cả 3 provider fail (test env/mock): record `failed`, `original_audio_path` tồn tại, `error_message` rõ ràng, nút retry hoạt động; retry sau khi sửa → `completed`.
- Meeting dài >20MB: chunk đúng timestamp, 1 chunk fail rồi retry resume được.
- `/health` trả trạng thái provider/GPU chính xác, không lộ secret; UI hiển thị provider/device/retry và cảnh báo khi thiếu model.

**Codex prompt:**
```text
Thực hiện Phase 3 (Rev 2) trong SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md. Tạo backend/stt_providers.py gồm: GroqWhisperProvider (chain whisper-large-v3-turbo → whisper-large-v3, Retry-After, phân loại lỗi key/model/rate-limit), LocalFasterWhisperProvider (faster-whisper GPU-first: auto cuda→cpu, int8_float16, model small/base, OOM→fallback CPU), LocalZipformerProvider (sherpa_onnx Zipformer-vi-30M int8 CPU, offline non-Whisper). Cập nhật transcribe_audio_file dùng STT_PROVIDER_ORDER mặc định groq,local_whisper,local_zipformer + checkpoint chunk + provider_used/device_used. Sửa audio_service.split_audio_file offset thực. Thêm /health chi tiết (gpu/vram/model_cached), scripts/download_local_model.py, scripts/benchmark_stt.py, tests. Chạy benchmark thật trên RTX 3050 và ghi reports/benchmark-gpu.md + reports/verification-phase3.md. Không in key/secret, không commit model weights.
```

---

### Phase 4 — Dữ liệu chuẩn, migrate 15 record, backup & đóng gói record / one-click — 1–2 ngày

**Mục tiêu:** một nguồn dữ liệu duy nhất; 15 record cũ hiện đầy đủ trong app một-click; backup tự động phục hồi được; có export record hoàn chỉnh (audio + transcript + report); chốt đường chạy trên laptop.

**Files:**
- Tạo `backend/config.py`
- `backend/database.py`
- `backend/main.py` (startup backup/migration hook, export endpoint)
- Tạo `backend/storage.py` hoặc `scripts/migrate_legacy_data.py`, `scripts/backup_data.py`
- `launcher.py`, `run_app.bat`, `build_exe.ps1` (tuỳ quyết định §8)
- `frontend_v2/src/components/MeetingDetail.js`, `MeetingMinute.js` / `Report.js` (nút export bundle nếu làm)
- `backend/tests/test_storage_migration.py`
- `README.md`, `.env.example`

**Việc cần làm:**

1. **`backend/config.py` (single source of truth đường dẫn)**
   - `DATA_DIR = Path(os.getenv("LAXIS_DATA_DIR") or (LOCALAPPDATA/LaxisAssistant if win else ~/.laxis-assistant)).resolve()`
   - Subdirs: `audio/`, `backups/`, `models/`, `logs/`, `trash/`; `DB_PATH = DATA_DIR/"database.db"`; `DATABASE_URL` mặc định từ `DB_PATH` (vẫn cho env override cho test).
   - `audio_service`/`main.py`/`stt_providers` dùng `DATA_DIR`; `AUDIO_STORAGE_PATH` env nếu có vẫn ưu tiên (test).
   - `launcher.py`: set `LAXIS_DATA_DIR` (mặc định `%LOCALAPPDATA%\LaxisAssistant`), `DATABASE_URL` từ đó, `AUDIO_STORAGE_PATH=DATA_DIR/audio` — thống nhất dev và desktop (dev chạy từ backend vẫn dùng cùng DATA_DIR, trừ khi set `LAXIS_DATA_DIR` khác).
2. **Migrate legacy (`scripts/migrate_legacy_data.py`)**
   - Nguồn: `backend/database.db` (15 record) + `database.db` root (nếu có data) + audio legacy nếu có.
   - Luôn backup source trước (`sqlite3 backup` → `DATA_DIR/backups/legacy-YYYYMMDD-HHMMSS.db`); chạy `--dry-run` mặc định in kế hoạch; `--apply` mới ghi.
   - Merge idempotent: nếu đích rỗng → copy toàn bộ rows (giữ id/timestamps/JSON fields); nếu đích đã có → insert record chưa có (theo id + created_at) hoặc bỏ qua record trùng; cập nhật `original_audio_path` nếu path cũ tồn tại/copy được; không ghi đè dữ liệu mới hơn.
   - Sau merge chạy recovery cho id 15 (dùng insights từ transcript đã có) để record 15 thành `completed` nếu possible; nếu không gọi được LLM lúc migrate thì đánh dấu `failed` với message rõ + retry-insights UI; không được để kẹt `processing`.
   - Ghi báo cáo migrate: counts before/after, skipped, errors, backup path; idempotent chạy lại không nhân đôi.
   - `launcher.py`/startup gọi migrate tự động (dry-run/backup rồi apply) nếu phát hiện legacy DB và DB đích chưa có record đó; hoặc ghi rõ hướng dẫn chạy tay. Khuyến nghị tự động ở startup có backup + log.
3. **Backup & an toàn xóa (`backend/storage.py`, `main.py`)**
   - Hàm `backup_database(reason)` dùng `sqlite3` backup API (mở kết nối tới DB hiện tại, backup sang `DATA_DIR/backups/laxis-YYYYMMDD-HHMMSS-<reason>.db`), chạy `PRAGMA integrity_check` trên bản backup, giữ 10 bản gần nhất (xoá bản cũ nhất chỉ khi vượt 10 — ghi log).
   - Gọi backup: trước migration, lúc startup (nếu >24h từ backup gần nhất), trước khi DELETE record, trước migration schema; chạy trong thread/không block request quá lâu.
   - DELETE record: chuyển audio vào `DATA_DIR/trash/<id>-<name>` thay vì unlink ngay (hoặc backup DB trước); ghi log; có thể thêm chính sách dọn trash sau N ngày (không bắt buộc).
   - `attach_audio`: nếu record đã có audio cũ → chuyển vào trash trước khi thay; nếu record chưa completed/failed do thiếu audio → schedule retry-transcription.
   - Test: backup → sửa DB → restore từ backup ra temp → `integrity_check=ok` + counts đúng.
4. **Export record hoàn chỉnh (Should — nếu user muốn "đóng gói")**
   - `GET /api/transcriptions/{id}/export` trả ZIP gồm: `audio.<ext>` (nếu có), `transcript.json` (toàn bộ fields serialize), `transcript.txt`, `report.md`, `minute.docx` (nếu có meeting_minute), `tasks.json`; dùng `zipfile` trong memory/temp, header `Content-Disposition`.
   - UI `MeetingDetail` thêm nút "Xuất record (.zip)" gọi `apiUrl(...)` (hoặc `MeetingMinute` cạnh nút docx); toast lỗi nếu 404/422.
5. **Chốt đường chạy / đóng gói**
   - Khuyến nghị: trước mắt giữ `run_app.bat` (system Python đã có deps) + Next.js; nếu muốn 1-click nhanh hơn: dùng `next build` standalone và serve bằng node (giống launcher frozen) thay vì `next dev`; `launcher.py` kiểm tra `/health` có `data_dir_writable`.
   - Nếu build `Laxis.exe`: cập nhật `build_exe.ps1` + requirements để không kéo torch/faster-whisper vào exe (provider local cần Python env riêng hoặc bundle runtime ngoài); test mở app, record, đóng app kill sạch process con; nếu quá phức tạp → ghi rõ packaging là phase sau, không chặn mục tiêu trên laptop nếu `run_app.bat` đạt acceptance.
6. **Docs**
   - Cập nhật `README.md`: kiến trúc thực tế sau Phase 2/3, nơi lưu data, cách backup/restore, model local, env vars, troubleshooting; đánh dấu 2 file `MASTER_PLAN_*.md` cũ là historical/superseded (không xóa).
   - `.env.example`: đồng bộ `MAX_UPLOAD_BYTES`, thêm `STT_PROVIDER_ORDER`, `LOCAL_WHISPER_*`, `LAXIS_DATA_DIR` (comment).

**Acceptance:**
- Chạy migrate dry-run rồi apply trên bản copy → `DATA_DIR/database.db` có 15 record cũ + record test mới, không mất task (22 task), id 15 không còn kẹt processing; app mở bằng launcher thấy đúng list.
- Backup được tạo tự động khi start; restore thử OK; `integrity_check=ok`.
- Export ZIP record có audio + transcript + report + docx + tasks; mở được.
- `run_app.bat` (hoặc exe nếu chọn) mở app, dữ liệu đúng `DATA_DIR`, record thử → completed, đóng app không còn process con.

**Codex prompt:**
```text
Thực hiện Phase 4 trong SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md. Tạo backend/config.py + storage/backup + scripts/migrate_legacy_data.py (dry-run/apply, idempotent, backup sqlite3 trước, migrate 15 record backend/database.db vào DATA_DIR chuẩn và phục hồi id 15), thống nhất launcher.py/dev dùng cùng DATA_DIR, thêm export ZIP record + test. Không xóa DB cũ, không xóa record; chạy migrate trên data thật sau khi backup và ghi evidence vào reports/verification-phase4.md. Chỉ build exe nếu làm được mà không nhồi torch/faster-whisper.
```

---

### Phase 5 — Regression test, E2E nghiệm thu, dọn dẹp & tài liệu — 1 ngày

**Mục tiêu:** bằng chứng pass cho toàn bộ G1–G7; không còn lỗi lint no-undef; test tự động tái chạy được; bàn giao rõ ràng.

**Files:**
- `backend/tests/` (đủ bộ từ Phase 1–4)
- `tests/e2e/test_record_flow.py` (Playwright Python với fake media) hoặc `scripts/verify_e2e.py`
- `frontend_v2` lint clean (tối thiểu no-undef; sửa hooks nếu ảnh hưởng hành vi)
- `README.md`, `SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md` (cập nhật trạng thái), `reports/verification-*.md`

**Việc cần làm:**
1. Chạy toàn bộ test backend + E2E Playwright:
   - Launch Chromium với `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream` (hoặc quyền mic thật nếu user ngồi máy), mở app, bấm Record, đợi vài giây, Stop, chờ record `completed`; kiểm tra UI có report/action items không crash; kiểm tra file audio + DB.
   - Kịch bản offline/local: set `STT_PROVIDER_ORDER=local` → record → completed với provider local; set cả 2 provider fail → failed + audio + retry.
   - Kịch bản crash: kill browser giữa record; kill backend giữa transcribe; restart → recovery.
2. Chạy checklist thủ công trên laptop: record 30s mic thật (nếu user đồng ý), kiểm tra âm lượng/tiếng Việt, sleep/lock, đóng app; ghi kết quả.
3. Sửa các lint hooks còn lại nếu an toàn/không đổi hành vi lớn (tối thiểu không còn `no-undef`); chạy `npm run build` nếu quyết định dùng standalone; ghi cảnh báo dependency (không tự nâng Next nếu chưa được duyệt).
4. Cập nhật README + file này (status từng phase, evidence path, residual risks). Xóa các file tạm/scratch của Codex; không xóa backup/audio/DB.
5. Ghi `reports/verification-final.md`: map G1–G7 → command + output + file:line + record id minh chứng; ghi rõ phần chưa test được (nếu có) và lý do.

**Acceptance:** G1–G7 trong §5 đều có evidence thật; không còn finding P0 nào mở; các P1 còn lại được liệt kê residual + lý do chấp nhận; user xác nhận chạy thử trên laptop.

**Codex prompt:**
```text
Thực hiện Phase 5 trong SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md. Chạy lại toàn bộ test backend + E2E Playwright fake mic + manual checklist, sửa lỗi còn lại (không refactor rộng), cập nhật README + báo cáo reports/verification-final.md ánh xạ từng tiêu chí G1–G7 với command/output thực tế. Không xóa DB/audio/backup, không commit repo cha.
```

---

### Phase 6 — Kiến trúc đích: Frontend TSX redesign + Node.js backend + Electron installer `.exe` (REV 2 — PROPOSAL) — 15–22 ngày (~3–4 tuần)

> **Trạng thái:** PROPOSAL — chờ user chốt D7–D10 ở §8. **Không làm Phase 6 trước khi Phase 1–2 pass acceptance** (port kiến trúc trên nền chưa ổn định rất dễ nhân đôi lỗi). Giữ `backend/` Python làm bản tham chiếu tới khi 6B/6D pass E2E; không xóa DB/audio/code cũ.

**Mục tiêu tổng:**
1. Frontend chuyển hoàn toàn sang **TypeScript/TSX strict**, redesign UI đẹp/hiện đại (Laxis-like), trạng thái record/processing/retry rõ ràng, trải nghiệm desktop mượt.
2. Backend chính chuyển sang **Node.js (Fastify + TypeScript)** cho API, DB, WebSocket, job worker, gọi Groq LLM; parity đầy đủ API hiện tại và giữ tương thích DB SQLite.
3. Local GPU STT giữ chất lượng tốt nhất: **Node gọi `stt-worker` sidecar** (Python đóng gói) dùng faster-whisper CUDA RTX 3050 + Zipformer-vi-30M int8 CPU fallback; có phương án pure-Node dự phòng nếu user tuyệt đối không muốn Python.
4. Đóng gói **Electron + electron-builder NSIS** thành `Laxis-Setup-<version>.exe` cài **per-user** trên Windows 10/11 x64, không cần cài Python/Node/FFmpeg/WebView2, có first-run wizard + auto-update (tùy chọn).

**Stack đề xuất (theo personal stack rules + nhu cầu desktop):**

| Lớp | Công nghệ | Ghi chú |
|---|---|---|
| Frontend | Next.js 16 App Router + React 19 + **TypeScript strict** + Tailwind CSS v3 + shadcn/ui + lucide-react | `output: 'export'` (static) để Electron load qua `app://`; không SSR server riêng |
| State/Data | **Zustand** (UI state) + **TanStack Query** (server state, không fetch trực tiếp trong component) | Typed API client dùng chung types với backend |
| Backend | **Node.js 22 LTS + Fastify 5 + TypeScript strict + Zod + Drizzle ORM + better-sqlite3 + @fastify/websocket + pino** | pnpm/npm; test Vitest + `fastify.inject()` |
| Desktop shell | **Electron** (main/preload, `contextIsolation: true`, `nodeIntegration: false`) + **electron-builder (NSIS)** + electron-updater | Electron bundle sẵn Chromium/Node → máy đích không cần cài gì |
| Local STT | **`stt-worker` Python sidecar** (faster-whisper CUDA + sherpa-onnx Zipformer CPU), local HTTP/stdio JSON-lines | Lý do: CTranslate2 CUDA mature; `sherpa-onnx-node` prebuilt chủ yếu CPU, build CUDA thủ công không phù hợp installer đa máy |
| Media | ffmpeg/ffprobe bundled trong `extraResources` | Không phụ thuộc PATH máy user |
| Test | Backend Vitest; Frontend Vitest + Testing Library; E2E Playwright; smoke test installer | Gate từng sub-phase |

**Vì sao backend Node + sidecar Python (thay vì pure Node)?**
- GPU STT cho tiếng Việt chất lượng nhất hiện là `faster-whisper` (CTranslate2 CUDA) — hệ sinh thái Python; ONNX Node GPU (DirectML/WebGPU) kém ổn định hơn cho model Whisper/multi-model.
- `sherpa-onnx-node` là addon npm nhưng bản prebuilt phổ biến chạy CPU; muốn CUDA phải tự build sherpa-onnx — không "máy nào cũng cài" được.
- Backend Node vẫn là backend chính (API/DB/job/WS/LLM); sidecar chỉ là inference worker nội bộ, đóng gói chung trong installer, tự spawn/health-check/restart. Nếu user muốn **không có Python tuyệt đối** → chọn D8(b): pure Node + Zipformer ONNX CPU (tạm bỏ GPU Whisper), ghi rõ đánh đổi.

#### Phase 6A — Frontend TypeScript/TSX + redesign UI (4–5 ngày)

**Files chính:**
- Config: `frontend_v2/tsconfig.json`, `frontend_v2/next.config.ts`, `frontend_v2/tailwind.config.ts`, `postcss.config.mjs`, `package.json` (thêm `typescript`, `@types/react`, `@types/react-dom`, `@types/node`, `tailwindcss@3`, `postcss`, `autoprefixer`, `class-variance-authority`, `clsx`, `tailwind-merge`, `lucide-react`, `zustand`, `@tanstack/react-query`, shadcn/ui deps `@radix-ui/*`, `sonner`, dev `vitest`, `@testing-library/react`, `jsdom`)
- Chuyển toàn bộ `src/**/*.js` → `src/**/*.tsx` / `*.ts`: `src/app/layout.tsx`, `page.tsx`, `globals.css`; `src/components/*` (Sidebar, MeetingList, MeetingCard, MeetingDetail, Report, MeetingMinute, MindMapView, TranscriptViewer, FloatingDockPlayer, LiveCaptions, NewRecordingModal, VoiceKeyboardView, TaskView, FoldersView, SharedView, TemplatesView, ErrorBoundary) + `src/components/recording/RecordDock.tsx`, `StatusBadge.tsx`, `Waveform.tsx`, `EmptyState.tsx`, `SkeletonList.tsx`
- `src/components/ui/*` shadcn: button, card, dialog, tabs, badge, progress, tooltip, select, input, textarea, skeleton, dropdown-menu, sheet, sonner
- `src/types/meeting.ts` (khớp `serialize()` backend: `Meeting`, `Segment`, `TaskItem`, `MeetingMinute`, `ActionItem`, `PipelineStage`, `ProviderStatus`, `HealthResponse`), `src/lib/api.ts` (typed `apiFetch<T>`, `ApiError`), `src/lib/queries.ts` (hooks TanStack Query cho meetings/tasks/health/usage), `src/store/useAppStore.ts` (Zustand: uiLang, navView, selectedMeetingId, recording state), `src/lib/i18n.ts` (vi/en đầy đủ), `src/lib/format.ts`
- `src/app/settings/page.tsx` hoặc SettingsDialog: data dir, STT provider/GPU status, Groq key (chỉ nhập/kiểm tra qua backend, không hiển thị lại), model download/retry, backup now, export/logs
- Tests: `src/components/__tests__/*.test.tsx`; `e2e/record-flow.spec.ts`

**Việc cần làm:**
1. Bật TypeScript strict (`strict: true`, `noUncheckedIndexedAccess`, `noImplicitAny`), `@/*` alias; xóa dần file `.js` (rename bằng `git mv`/copy, giữ diff sạch); sửa mọi `any` → type/`unknown` narrow.
2. Áp dụng design system theo `web-design-hub` + `evals/checklists/ui-design.md` (đọc trước khi code): tokens màu, spacing, typography Inter, radius/shadow, dark mode optional; layout 3 vùng sidebar + topbar + content; responsive 1024–1600px.
3. **Redesign UI cụ thể:**
   - Sidebar: brand, menu (Meetings/Tasks/Folders/Templates/Voice Keyboard/Settings), quota card thật từ `/api/usage`, user card gọn; active state rõ.
   - Meetings list: card có tiêu đề, thời lượng, ngôn ngữ, summary 2 dòng, **StatusBadge** (recording/queued/processing/completed/failed) + thời gian; skeleton khi load; empty state có CTA.
   - Meeting detail: header title inline edit, metadata, tabs Notes/Tasks/Mind map/Minute với Radix Tabs; **Report**: Overview/Action Items/Topics đẹp, checkbox task real; khi processing hiển thị progress theo stage + cho xem transcript đã có; khi failed có banner + nút retry; khi thiếu audio legacy có badge nhẹ.
   - Recording: modal/wizard start gọn; **RecordDock** nổi bật với timer, trạng thái kết nối WS/server, waveform animation đơn giản (CSS), nút Stop rõ; cảnh báo khi mất kết nối; không phụ thuộc Web Speech.
   - Transcript drawer: segment cards timestamp click để seek, speaker badge màu, rename inline, search highlight, export TXT/JSON.
   - Floating dock player: play/pause/seek/speed, Ask AI popover, transcript toggle, nút record.
   - Settings: provider/GPU status badges, model cache/download progress, Groq key form (masked), data dir + open folder, backup status.
   - Toasts (`sonner`) cho mọi action; ErrorBoundary đẹp có nút reload + copy log path; i18n vi/en đầy đủ; keyboard focus/aria.
4. Chuyển data-fetching sang TanStack Query (mutations invalidate `['meetings']`, `['tasks']`, `['health']`), polling meeting đang processing bằng `refetchInterval` có điều kiện; Zustand chỉ giữ UI state (không duplicate server state).
5. `next.config.ts`: đặt `output: 'export'` + `images.unoptimized: true` (kiểm tra Next 16.4 docs trong `node_modules/next/dist/docs/` trước khi sửa cấu hình); API base URL lấy từ runtime config (Electron truyền port qua preload/`window.__LAXIS__`) thay vì hardcode `localhost:8000`; fallback dev vẫn dùng `NEXT_PUBLIC_API_BASE_URL`.
6. Thêm `focus`/`visibilitychange` refresh health; microphone permission UX; chống gọi API khi app chưa sẵn sàng.

**Acceptance 6A:**
- `npx tsc --noEmit` pass (0 error), `npm run lint` pass (không còn `no-undef`; hooks warnings xử lý hoặc documented), `npm run build` pass (static export ra `out/`).
- Không còn file `.js/.jsx` trong `src/` (trừ config root nếu cần).
- Playwright/Vitest: render list/detail với meeting có action items (không crash), error/empty/processing states, i18n; UI mở trong Electron/trình duyệt hiển thị đúng record cũ (dùng mock/live API).
- Không fetch trực tiếp trong component (grep `fetch(` trong `src/components` = 0; mọi thứ qua `lib/api` + hooks).
- Screenshot trước/sau lưu `reports/ui-redesign/` để user duyệt.

**Codex prompt 6A:**
```text
Thực hiện Phase 6A (Rev 2) trong SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md. Chuyển frontend_v2/src sang TypeScript/TSX strict + Tailwind v3 + shadcn/ui + Zustand + TanStack Query; redesign UI theo checklist trong phase; giữ nguyên hành vi API (dùng endpoint hiện có/Python trước khi Node backend xong). Đọc docs Next 16 trong node_modules/next/dist/docs trước khi sửa config. Chạy tsc --noEmit, lint, build (static export), tests; lưu screenshot vào reports/ui-redesign/. Không xóa tính năng cũ, không đổi API contract khi chưa có 6B.
```

#### Phase 6B — Backend Node.js (Fastify + TypeScript) + migrate dữ liệu (5–7 ngày)

**Files chính (mới trong `server/`):**
- `server/package.json`, `server/tsconfig.json`, `server/vitest.config.ts`, `server/.env.example`
- `src/index.ts` (bootstrap, graceful shutdown), `src/app.ts` (build Fastify app), `src/config.ts` (Zod parse env, DATA_DIR, port, secret token), `src/lib/logger.ts` (pino), `src/lib/errors.ts`, `src/lib/auth.ts` (local token header cho API nội bộ nếu port mở)
- `src/db/client.ts`, `src/db/schema.ts` (Drizzle: transcriptions, tasks, transcription_chunks, live_sessions, schema_migrations — **giữ schema SQLite tương thích bản Python**, cột mới thêm bằng migration), `src/db/migrate.ts`, `src/db/backup.ts`
- `src/routes/health.ts`, `transcriptions.ts`, `transcription-actions.ts` (rename-speaker, retry-insights, retry-transcription, ask, minute.docx), `audio.ts` (GET/POST audio), `export.ts` (ZIP), `tasks.ts`, `live.ts` (POST /api/live-sessions + WS /ws/live/:id), `maintenance.ts` (recover, backup)
- `src/services/audio.ts` (spawn ffmpeg/ffprobe bundled, get duration, normalize, chunk chính xác), `src/services/storage.ts` (DATA_DIR, migrate legacy `backend/database.db` → DATA_DIR, backup sqlite online, trash), `src/services/jobs.ts` (worker bền DB: claim atomic, retry, watchdog, startup recovery — port logic Phase 2), `src/services/live.ts` (persist session + chunks), `src/services/stt/index.ts` (provider chain: Groq → localWorker → zipformer), `src/services/stt/groq.ts`, `src/services/stt/localWorkerClient.ts`, `src/services/insights.ts` (Groq LLM chain + map-reduce + JSON robust parse), `src/services/diarization.ts`, `src/services/minute-docx.ts` (dùng package `docx`), `src/services/export.ts` (zip: audio + transcript.json/txt + report.md + minute.docx + tasks.json)
- `src/schemas/*.ts` (Zod request/response), `src/types.ts`
- `test/api-parity.test.ts`, `test/live-ws.test.ts`, `test/jobs-recovery.test.ts`, `test/migrate.test.ts`, `test/export.test.ts`
- `scripts/parity-check.mjs` (gọi cùng bộ fixture vào Python backend & Node backend, so sánh JSON schema/keys)

**Việc cần làm:**
1. **API contract parity:** liệt kê toàn bộ endpoint hiện tại từ `backend/main.py` (kể cả `/health`, `/api/folders`, `/api/usage`, PATCH/DELETE, `web-speech-finalize` legacy) và implement đủ trong Fastify; field JSON giữ đúng tên/kiểu để frontend 6A dùng chung types; error format `{detail}` giữ tương thích hoặc cập nhật frontend tương ứng.
2. **DB tương thích:** bảng `transcriptions`/`tasks` giữ nguyên tên cột; dùng Drizzle migrations (`_migrations` table); mở DB file hiện có của Python đọc/ghi được; test copy `backend/database.db` → Node mở → đủ 15 record + 22 tasks; không sửa DB gốc khi test.
3. **Storage & backup:** dùng chung logic Phase 4 (DATA_DIR, migrate idempotent, backup sqlite bằng `db.backup()` của better-sqlite3, trash khi xóa, guard không ghi ngoài DATA_DIR).
4. **Job worker:** port đúng logic Phase 2 (claim bền, heartbeat, retry, watchdog, startup recovery); pipeline `recording → queued → transcribing → diarizing → analyzing → completed/failed`; lưu `pipeline_stage`, `job_error`, `job_attempts`, `provider_used`, `device_used`.
5. **STT/LLM:** Groq qua `openai` npm SDK hoặc `fetch` có retry/`Retry-After`; local qua `localWorkerClient` gọi `stt-worker` (HTTP `127.0.0.1:<port>`/stdio, timeout, restart on crash); Zipformer CPU trực tiếp qua `sherpa-onnx-node` **nếu** chọn pure-Node/hybrid; checkpoint từng chunk trong DB/sidecar; JSON parse robust như Python; minute docx tương đương `report_docx.py`.
6. **WebSocket live:** implement đúng protocol Phase 2 (`{"type":"audio","sequence":n}` + binary chunk → append + ack; `stop` → queue finalize; disconnect → finalize từ audio đã lưu; reconnect/dup/gap); test bằng `ws`/Fastify inject.
7. **Security local:** bind `127.0.0.1` port ephemeral; token nội bộ sinh mỗi lần chạy (Electron truyền cho renderer/preload); giới hạn CORS chỉ app origin; không log key; rate-limit nhẹ cho endpoint nội bộ; validate toàn bộ body/params bằng Zod.
8. **Quyết định Python backend:** sau khi parity tests + migrate + E2E pass, đổi `backend/` thành legacy reference (có thể chuyển vào `legacy-python-backend/` sau khi user duyệt); không xóa ngay; ghi README cách rollback.

**Acceptance 6B:**
- `npm test` pass: API parity fixtures (cùng input → cùng status + keys), live WS, job recovery, migrate test đủ 15 record/22 tasks, export zip.
- Chạy Node server + frontend 6A: record 30s (fake mic) → completed; chạy offline với local worker; retry-transcription/insights hoạt động; mở meeting cũ hiển thị đủ report/minute/tasks.
- Restart Node giữa transcribe → recovery chạy tiếp; không kẹt `processing`.
- Không có secret trong log; API chỉ listen localhost; `npm run build`/`tsc --noEmit` pass.
- So sánh hiệu năng cơ bản: API local p95 < 50ms; không rò memory sau 10 record.

**Codex prompt 6B:**
```text
Thực hiện Phase 6B (Rev 2) trong SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md. Tạo server/ Fastify + TypeScript strict + Drizzle/better-sqlite3 với full API parity backend/main.py, job worker bền (port Phase 2), storage/backup/migrate, STT provider chain gọi Groq + localWorkerClient + Zipformer CPU, insights/diarization/minute-docx/export, live WebSocket. Viết test parity/WS/recovery/migrate. Không sửa/xóa backend/ Python và DB thật; test dùng DB copy/temp; ghi evidence reports/verification-phase6b.md.
```

#### Phase 6C — `stt-worker` GPU sidecar + model manager (3–4 ngày)

**Files chính (mới trong `stt-worker/`):**
- `stt-worker/worker.py` (HTTP server localhost hoặc stdio JSON-lines; endpoints `/health`, `/warmup`, `/transcribe`, `/unload`; graceful shutdown; logging pino-style/JSON)
- `stt-worker/providers/faster_whisper_gpu.py`, `providers/sherpa_zipformer.py`, `stt-worker/model_manager.py`, `stt-worker/config.py`
- `stt-worker/requirements-gpu.txt` / `requirements-cpu.txt` (pin `faster-whisper`, `ctranslate2`, `sherpa-onnx`, `numpy`, cuBLAS/cuDNN wheels), `stt-worker/build.ps1` (PyInstaller/Nuitka onefile `stt-worker.exe`; hoặc bundle embedded Python nếu PyInstaller gặp vấn đề với ctranslate2/torch — ghi rõ phương án)
- `scripts/download_models.mjs` hoặc `stt-worker/download_models.py` (checksum SHA-256, resume, verify file list; model dir `DATA_DIR/models`)
- `stt-worker/tests/test_worker.py`, `reports/benchmark-gpu.md` (cập nhật từ Phase 3)

**Việc cần làm:**
1. Port `LocalFasterWhisperProvider` + `LocalZipformerProvider` từ Phase 3 sang worker; protocol request/response rõ ràng (`{audioPath, language, prompt, model, device, computeType}` → `{text, segments, language, provider, device, model, elapsedMs}`); chunk long audio bên trong worker hoặc Node gửi từng chunk (chọn 1 cách, ghi rõ; khuyến nghị Node quản lý chunk/checkpoint như Phase 3, worker chỉ transcribe 1 file).
2. GPU tuning RTX 3050 4GB: mặc định `device=auto` (cuda nếu khả dụng), `compute_type=int8_float16`, `model=small`; thử `base` trước nếu model `small` chưa tải; không load 2 model GPU cùng lúc; `vad_filter=true`; `beam_size=5`; `num_workers=1`; xử lý OOM/CUDA init lỗi → fallback CPU → fallback Zipformer; log không lộ đường dẫn nhạy cảm/không leak secret.
3. Worker lifecycle: Node spawn khi khởi động (lazy hoặc ngay), chờ `/health` sẵn sàng (timeout), tự restart tối đa N lần nếu crash, kill sạch khi app quit; không mở port ra ngoài `127.0.0.1`, token nội bộ.
4. Model manager: danh sách model bắt buộc/optional (Zipformer ~32MB bắt buộc; faster-whisper base/small tùy chọn GPU pack), trạng thái cached/missing, tải xuống có progress/checksum/resume; offline mode nếu đã cached; UI settings hiển thị và cho phép tải/xóa model (không xóa model đang dùng).
5. Đóng gói worker: ưu tiên `stt-worker.exe` PyInstaller/Nuitka; test trên máy sạch không có Python (nếu PyInstaller lỗi với CTranslate2/CUDA DLL → bundle thư mục `python-embed` + site-packages hoặc dùng embedded Python ZIP; ghi rõ kích thước + cách build trong `stt-worker/README.md`). GPU pack (cuBLAS/cuDNN) có thể là component riêng tải khi setup nếu installer quá lớn; CPU/Zipformer phải chạy được ngay không cần GPU pack.
6. Benchmark trên laptop này: đo load time, RTF, peak VRAM cho `base`/`small` (GPU) vs CPU vs Zipformer; 10 record liên tiếp không rò VRAM; lưu `reports/benchmark-gpu.md` và dùng số liệu thật để chốt model mặc định.

**Acceptance 6C:**
- `stt-worker.exe` chạy standalone trên máy Windows (có Python hoặc không), `/health` trả GPU/VRAM/model; transcribe 30s tiếng Việt với `small` GPU đạt RTF tốt (ghi số thực tế; mục tiêu < 0.2 nếu khả thi) không OOM; CPU/Zipformer fallback chạy khi không có CUDA.
- Node backend (6B) gọi worker thành công; khi worker crash → Node restart worker và retry record; khi app quit → không còn process `stt-worker` treo.
- Model download/verify hoạt động offline sau khi cache; không commit weights; installer size được ghi lại.

**Codex prompt 6C:**
```text
Thực hiện Phase 6C (Rev 2) trong SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md. Xây stt-worker/ (Python sidecar HTTP/stdio) gồm faster-whisper GPU provider (CUDA int8_float16, auto fallback CPU/Zipformer, xử lý OOM) + sherpa-onnx Zipformer-vi-30M int8 CPU provider + model manager (checksum/resume/offline) + build script stt-worker.exe; cập nhật Node localWorkerClient gọi worker. Benchmark thật RTX 3050 và ghi reports/benchmark-gpu.md; test worker standalone + crash/restart; không commit secret/model.
```

#### Phase 6D — Electron shell + NSIS installer + auto-update (3–5 ngày)

**Files chính (mới trong `desktop/`):**
- `desktop/package.json`, `tsconfig.json`, `electron-builder.yml`
- `desktop/src/main.ts`, `desktop/src/preload.ts`, `desktop/src/window.ts` (BrowserWindow 1366×850, min 1024×700, single instance lock, icon), `desktop/src/backend.ts` (start Fastify in-process/utilityProcess trên 127.0.0.1 ephemeral port, truyền token cho preload), `desktop/src/sidecar.ts` (spawn stt-worker), `desktop/src/permissions.ts` (setPermissionRequestHandler chỉ cho mic app origin), `desktop/src/updater.ts` (electron-updater generic/GitHub feed), `desktop/src/menu.ts`, `desktop/src/paths.ts` (userData/DATA_DIR/logs)
- `desktop/build/icon.ico`, `desktop/build/installer.nsh` (nếu cần custom NSIS), `scripts/build-installer.ps1`, `scripts/smoke-install.ps1`
- `.github/workflows/build-windows.yml` (npm ci → build frontend/server/worker → electron-builder --win nsis → upload artifact; không nhúng secret)
- `desktop/README.md` (phát hành, ký số, rollback, auto-update)

**Việc cần làm:**
1. **Electron main:**
   - Bật `contextIsolation: true`, `nodeIntegration: false`, `sandbox` hợp lý; preload chỉ expose API whitelist (`window.laxis = { apiBase, token, version, openDataDir, checkUpdate, onUpdateStatus }`).
   - Start Node backend (import Fastify app trong main process hoặc `utilityProcess.fork` để không block UI); dùng port ephemeral + token; chờ `/health` xong mới load UI; graceful shutdown khi quit, kill `stt-worker`, đóng DB.
   - Load Next static export từ `resources/web` qua custom `app://` protocol (hoặc local HTTP server nội bộ); CSP chặt; chặn navigation ngoài.
   - Microphone: xử lý `session.setPermissionRequestHandler` cho `media`; test getUserMedia/MediaRecorder trong Electron trên Windows; `setPermissionCheckHandler`.
   - Single instance lock; tray optional; khi close cửa sổ nếu đang record → cảnh báo (dialog) thay vì cắt ngang; logs ở `%LOCALAPPDATA%\LaxisAssistant\logs`.
2. **First-run wizard & settings:**
   - UI wizard (trang `/setup` hoặc modal): chào mừng → phát hiện GPU (`/health` từ worker: tên GPU, VRAM) → chọn provider order (Groq + Local GPU + Zipformer) → nhập `GROQ_API_KEY` (test kết nối, lưu bằng `safeStorage`/Windows Credential Manager, không ghi plaintext `.env` vào máy user) → tải/verify model (Zipformer bắt buộc ~32MB; faster-whisper small tùy chọn) → test mic 3s → xong.
   - Có nút "Bỏ qua / dùng sau"; Settings mở lại được; không chặn record nếu chưa có Groq (vẫn lưu audio + local).
3. **electron-builder NSIS:**
   - `win.target: nsis`, `arch: [x64]`; `nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, createDesktopShortcut: true, createStartMenuShortcut: true, deleteAppDataOnUninstall: false }`; artifact `Laxis-Setup-${version}.exe`; installer per-user vào `%LOCALAPPDATA%\Programs\Laxis\` không cần admin/UAC.
   - `extraResources`: `web/` (Next static export), `server/` (hoặc bundle vào main), `stt-worker/` (exe/resources), `models/` (Zipformer bundled; faster-whisper tùy dung lượng/chọn tải sau), `ffmpeg.exe`, `ffprobe.exe`; `asarUnpack` cho native modules (`better-sqlite3`, `sherpa-onnx-node` nếu dùng).
   - Dung lượng dự kiến: Electron+app ~120–200MB; ffmpeg/ffprobe ~80–100MB; Zipformer ~32MB; faster-whisper small ~500MB (nếu bundle) hoặc tải sau; cần ghi rõ kích thước thực tế sau build. Cân nhắc NSIS split "Core (bắt buộc) + GPU/Whisper pack (tùy chọn)" nếu installer quá lớn.
   - Code signing: nếu có certificate (`CSC_LINK`, `CSC_KEY_PASSWORD` env trong CI, không commit) → ký exe/installer để giảm SmartScreen; nếu chưa có, ghi chú rõ "Unknown publisher".
4. **Auto-update:**
   - `electron-updater` với generic feed (hoặc GitHub Releases), kiểm tra sau startup + menu "Kiểm tra cập nhật"; tải nền, hỏi user restart; verify signature/hash; rollback nếu lỗi; kênh `stable`/`beta` qua env; không tự update khi đang record.
   - Nếu user không cần auto-update ngay: vẫn đặt khung, bật sau (D10).
5. **Data & upgrade:**
   - Data ở `%LOCALAPPDATA%\LaxisAssistant` (giữ như Phase 4); lần đầu chạy bản Electron tự migrate DB/audio từ bản Python (nếu có) đúng 1 lần, backup trước; không xóa data khi uninstall trừ khi user tick; version kế thừa schema migration.
6. **CI & phát hành:**
   - GitHub Actions `windows-latest`: setup Node 22, Python 3.13, npm ci; build frontend static, server tsc, worker (cache), electron-builder `--win nsis --publish never`; chạy smoke test cài silent `Laxis-Setup-x.exe /S` (hoặc kiểm tra artifact + chạy `Laxis.exe` headless `--smoke-test` in CI nếu khả thi); upload artifact; release tag → upload installer + latest.yml (auto-update metadata).
7. **Test trên máy thật:**
   - Cài trên laptop này (gỡ bản cũ trước), cài thử trên máy ảo/Windows sạch nếu có (hoặc user account mới); test không cần Python/Node/FFmpeg cài sẵn; test không có GPU NVIDIA (dùng CPU/Zipformer); test đường dữ liệu migrate; test nâng cấp version giả lập (đổi version) giữ data; test uninstall.

**Acceptance 6D:**
- `Laxis-Setup-<version>.exe` build thành công từ CI/script, cài per-user không cần admin trên Windows 10/11 x64; shortcut + Start Menu hoạt động; app mở < 8s (mục tiêu, đo thực tế), không cửa sổ terminal.
- Máy sạch không có Python/Node/FFmpeg vẫn record 30s → transcript → report hoạt động (Groq hoặc local Zipformer); có NVIDIA → GPU fast path hoạt động; không NVIDIA → CPU/Zipformer fallback.
- First-run wizard chạy trọn vẹn; API key lưu an toàn (không plaintext); model tải/verify offline; mic test hoạt động.
- Nâng cấp version giữ nguyên 15 record + audio + settings; uninstall không xóa data mặc định; khi quit không còn process `Laxis.exe`/backend/`stt-worker` treo.
- Auto-update check trả trạng thái đúng với feed giả lập (nếu bật D10).
- Tài liệu phát hành + rollback plan + size/license report (Electron, FFmpeg build license, model licenses) có trong `desktop/README.md`.

**Codex prompt 6D:**
```text
Thực hiện Phase 6D (Rev 2) trong SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md. Tạo Electron shell (main/preload an toàn, start Fastify Node ephemeral port + token, spawn/quản lý stt-worker, app:// load Next static export, xử lý quyền mic), first-run setup wizard (GPU detect, provider order, Groq key lưu safeStorage/Credential Manager, model download, mic test), electron-builder NSIS per-user (artifact Laxis-Setup-<ver>.exe, ffmpeg + worker + model resources, icon), electron-updater khung, CI GitHub Actions windows. Chạy build installer thật + smoke test trên laptop này; ghi kích thước, command, kết quả vào reports/verification-phase6d.md. Không nhúng secret/key vào installer/CI log.
```

**Rủi ro & lưu ý Phase 6 (ghi rõ trong proposal):**
- **Khối lượng lớn:** port backend Python → Node + UI TSX + Electron là dự án con ~3–4 tuần; phải làm sau Phase 1–2 và có parity tests, không “big bang” xóa backend cũ.
- **License:** Zipformer-vi-30M (`CC-BY-NC-ND-4.0`) chỉ phi thương mại; FFmpeg build (`ffmpeg-static`/GPL) cần kiểm tra license khi phân phối installer thương mại; model faster-whisper (MIT) + OpenAI weights cần xem điều khoản; ghi license report trước khi phát hành.
- **GPU đa máy:** máy NVIDIA khác đời/VRAM có thể cần compute type/model khác; auto-detect + fallback CPU/Zipformer; CUDA DLL bundling có thể tăng installer ~vài trăm MB; không có GPU vẫn phải chạy được.
- **SmartScreen/Auto-update:** không có code-signing cert sẽ bị cảnh báo "Unknown publisher"; auto-update cần ký số + feed HTTPS đáng tin cậy.
- **Pure Node (không Python):** nếu chọn D8(b), bỏ GPU faster-whisper; dùng `sherpa-onnx-node` Zipformer CPU (~32MB, rất nhanh) + có thể `onnxruntime-node-gpu` DirectML cho ONNX model tương thích — chất lượng tiếng Việt/punctuation cần benchmark lại; không khuyến nghị nếu cần GPU Whisper chất lượng cao.

---

## 7. THỨ TỰ ƯU TIÊN THỰC THI

```text
[NGAY]        Phase 0: backup DB + baseline
[1–2 ngày]    Phase 1: MIME 415 + Report crash + recovery/id15 + retry-transcription + UI trạng thái + test
[2–4 ngày]    Phase 2: WS live session ghi audio liên tục xuống đĩa + worker bền + IndexedDB fallback
[2–4 ngày]    Phase 3 (Rev 2): STT chain Groq → local faster-whisper GPU (CUDA int8_float16) → Zipformer-vi-30M CPU; checkpoint + health + benchmark RTX 3050
[1–2 ngày]    Phase 4: DATA_DIR chuẩn + migrate 15 record + backup + export ZIP + chốt one-click
[1 ngày]      Phase 5: E2E + regression + docs + bàn giao
[15–22 ngày]  Phase 6 (Rev 2 — proposal): 6A TSX UI redesign (4–5d) → 6B Node.js/Fastify backend parity (5–7d) → 6C stt-worker GPU sidecar (3–4d) → 6D Electron + NSIS installer + auto-update (3–5d)
```

Thứ tự bắt buộc: **Phase 0 → 1** (nếu không, mọi test sau đều có thể mất data/id 15) → **2** (chống mất audio) → **3** (chống phụ thuộc Groq + tận dụng GPU) → **4** (gom data/backup/packaging) → **5** (baseline pass G1–G7) → **Phase 6** (đổi kiến trúc TSX/Node/Electron — chỉ bắt đầu khi Phase 1–2 pass acceptance; 6A và 6B có thể song song nếu có 2 người, còn 1 người thì làm tuần tự 6A → 6B → 6C → 6D). Có thể làm Phase 4 mục 1–2 (DATA_DIR + migrate) sớm hơn ngay sau Phase 1 nếu muốn dùng bản launcher ngay.

---

## 8. QUYẾT ĐỊNH CẦN USER CHỐT (trước Phase 3–4 & Phase 6)

| # | Quyết định | Lựa chọn | Khuyến nghị |
|---|---|---|---|
| D1 | Chế độ STT mặc định | (a) Groq trước → local fallback; (b) Local trước → Groq fallback; (c) Local-only offline | **(a)** cho chất lượng tiếng Việt + tốc độ khi có mạng; local là lưới an toàn. Nếu bảo mật cao → (c) |
| D2 | Model local + GPU | (a) **faster-whisper GPU-first**: `small` (~500MB, mặc định) / `base` (đã cache ~296MB) / `medium` (~1.5GB, chỉ nếu benchmark đủ VRAM 4GB), `int8_float16`; (b) **Zipformer-vi-30M int8 CPU** (~32MB, non-Whisper, RTF ~0.011, license `CC-BY-NC-ND-4.0` phi thương mại); (c) cả hai: GPU faster-whisper + Zipformer CPU fallback | **(c)**; benchmark thật trên RTX 3050 để chốt `small` vs `base`; nếu dùng thương mại phải chọn model/model license khác cho Zipformer |
| D3 | Nơi lưu data chuẩn | (a) `%LOCALAPPDATA%\LaxisAssistant` (launcher hiện tại) + migrate 15 record; (b) giữ trong project `backend/data` | **(a)**; backup + migrate idempotent, không xóa DB cũ |
| D4 | Đóng gói chạy | (a) Trước Phase 6: `run_app.bat` + system Python (ổn định, đã có deps); (b) Phase 6D: **Electron + NSIS `Laxis-Setup-<version>.exe`** cài per-user, không cần Python/Node/FFmpeg | **(a) cho Phase 1–5 → (b) ở Phase 6D**; không build PyInstaller `Laxis.exe` cũ nữa nếu đã chốt Phase 6 |
| D5 | Xử lý 15 record cũ & id 15 | Giữ tất cả, migrate; id 15 phục hồi insights từ transcript đã có (không audio) | Giữ nguyên, không xóa; ghi chú "legacy, audio missing" trên UI nếu cần |
| D6 | Live captions | Giữ Web Speech optional (có mạng) hay bỏ hẳn? | Giữ optional, không phụ thuộc; không dùng làm nguồn transcript chính |
| D7 | Kiến trúc backend Phase 6 | (a) **Node.js/Fastify là backend chính + Python `stt-worker` sidecar** chỉ cho GPU inference (faster-whisper CUDA + Zipformer CPU); (b) **Pure Node, không Python**: `sherpa-onnx-node` Zipformer CPU (+ optional `onnxruntime-node-gpu` DirectML/WebGPU), bỏ faster-whisper GPU | **(a)** vì CTranslate2 CUDA ổn định + chất lượng tiếng Việt tốt nhất; sidecar vẫn được đóng gói trong installer, user không cần cài Python. Chọn (b) chỉ khi bắt buộc không có Python, chấp nhận đánh đổi GPU/quality |
| D8 | Chiến lược GPU local | (a) GPU-first faster-whisper `small` int8_float16 khi có NVIDIA, fallback CPU → Zipformer CPU; (b) CPU-only (Zipformer hoặc faster-whisper CPU); (c) GPU-first + cho phép `medium` nếu VRAM trống đủ | **(a)**; chỉ thử `medium`/`large-v3-turbo` sau khi có số đo VRAM thực tế; **không** đẩy Zipformer 30M lên GPU (CPU đã ~90× realtime) |
| D9 | Nội dung installer | (a) Core nhẹ: Electron + ffmpeg + Zipformer ~32MB; faster-whisper `small`/GPU pack tải trong first-run wizard (có checksum/resume) ; (b) bundle luôn mọi thứ (installer to hơn ~500MB–1GB+) để offline 100% ngay sau cài | **(a)** cho cài nhanh/dễ; vẫn đạt offline sau khi wizard tải model; nếu cần cài offline hoàn toàn → (b) |
| D10 | Auto-update & ký số | (a) Bật `electron-updater` (GitHub Releases/generic feed) + ký số nếu có cert; (b) Installer thủ công, chưa auto-update; (c) Có auto-update nhưng chưa ký số (chấp nhận cảnh báo SmartScreen) | **(a)** nếu có cert/feed; nếu chưa có cert vẫn làm installer + đặt khung auto-update, bật sau; ghi rõ giới hạn SmartScreen |

> Nếu user không trả lời, Codex thực hiện Phase 0–2 theo mặc định; **không tự ý đổi D1–D10** ở Phase 3–6 khi chưa được xác nhận. Phase 6 chỉ bắt đầu sau khi Phase 1–2 pass acceptance và user xác nhận D7–D10.

---

## 9. PROMPT TỔNG QUÁT CHO CODEX (dùng khi mở session mới)

```text
Bạn là Codex, làm việc tại C:\Users\Acer\Desktop\My carrer\speech to text.
Hãy đọc SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md (Rev 2) và thực hiện theo phase được giao (Phase __).
Quy tắc bắt buộc:
- Đọc kỹ findings + phase tương ứng; chỉ sửa các file trong phạm vi phase; diff nhỏ, không refactor ngoài phạm vi.
- KHÔNG xóa/ghi đè backend/database.db, backend/data/audio, .env; không in giá trị secret; backup trước khi chạm DB thật.
- Không commit/push repo cha (repo có nhiều thay đổi untracked ngoài dự án).
- Phase 1–5: Python/FastAPI + frontend JS hiện tại; viết test backend pytest + E2E Playwright; không refactor rộng sang TS/Node khi chưa tới Phase 6.
- Phase 6: frontend TypeScript/TSX strict (không `any`), Tailwind v3 + shadcn/ui + Zustand + TanStack Query; backend Node.js (Fastify + TypeScript strict + Zod + Drizzle/better-sqlite3) phải có parity test với backend Python trước khi bỏ Python; GPU STT qua stt-worker sidecar (faster-whisper CUDA + Zipformer CPU) hoặc phương án D7 đã chốt; Electron bật contextIsolation, nodeIntegration false; không nhúng secret/key vào installer/CI; giữ `backend/` Python làm tham chiếu tới khi E2E Phase 6 pass; không xóa data người dùng khi uninstall (mặc định).
- Viết test cho hành vi sửa; chạy command thực tế (pytest/vitest/tsc/eslint/build/electron-builder smoke install tuỳ phase) và dán output + file:line làm bằng chứng vào reports/verification-phaseN.md.
- Nếu gặp quyết định ở §8 chưa được user chốt (D7–D10 cho Phase 6), hỏi user thay vì tự giả định.
- Kết thúc: báo cáo file đã tạo/sửa/xóa, command + kết quả, lỗi còn mở/residual risk trung thực.
```

---

## 10. VERIFICATION LOG CỦA AUDIT NÀY

| Hạng mục | Command / Cách làm | Kết quả |
|---|---|---|
| DB inspection | Python sqlite3 read-only `file:...?mode=ro` trên `database.db`, `backend/database.db` | root 0 row; backend 14 completed + 1 processing (id 15); tasks 22; tất cả audio path NULL |
| Audio dirs | Python glob/stat | 0 file ở mọi thư mục audio; `%LOCALAPPDATA%\LaxisAssistant` không tồn tại |
| API MIME test cô lập | FastAPI TestClient trong temp dir + dummy key, POST `/api/transcriptions` | `audio/webm;codecs=opus` → 415; `audio/mp3` → 415; `audio/webm` → 202 (temp dir đã xóa sạch) |
| Frontend lint | `cd frontend_v2 && npx eslint src --rule "no-undef:error" -f json` | 2 lỗi no-undef: `MeetingDetail.js:132`, `Report.js:167`; hooks: refs 8, set-state-in-effect 7, exhaustive-deps 1 |
| Backend syntax | `ast.parse` 5 file backend | OK |
| Deps/runtime | system Python import checks | fastapi/uvicorn/openai/sqlalchemy/docx/multipart/dotenv/faster_whisper/whisper/ctranslate2/torch/webview/PyInstaller/pytest/httpx/playwright đều có; CUDA devices = 1; `.venv` thiếu fastapi |
| Model cache | liệt kê HF cache | có `models--Systran--faster-whisper-base` ~295.8 MB |
| Tooling | `where ffmpeg/ffprobe/node/python`, netstat | ffmpeg/ffprobe 9.0.1 full build, node có; port 8000/3000 không listen |
| Packaging | `Test-Path Laxis.exe`, `.build-exe` | cả hai không tồn tại |
| Env keys | đọc tên key trong `backend/.env` (không in value) | `GROQ_API_KEY` set, `GROQ_BASE_URL`, `OPENAI_TRANSCRIPTION_MODEL=whisper-large-v3-turbo` |
| Test files | glob `*test*`, `*.spec.*`, `pytest.ini` | không có file nào |
| Giới hạn | — | Chưa chạy UI thật/mic thật/Groq API thật; chưa test WebView2 SpeechRecognition/MediaRecorder; chưa test build exe. Các phần này nằm trong acceptance Phase 1/2/4/5. |

## 11. NGUỒN THAM KHẢO REV 2 (GPU / LOCAL MODEL / NODE / INSTALLER)

> Đây là số liệu từ tài liệu/model card bên ngoài (chưa tự benchmark trên laptop này) — Phase 3/6C bắt buộc benchmark thật trước khi chốt model/tham số.

- **sherpa-onnx Vietnamese Zipformer models** (model `sherpa-onnx-zipformer-vi-30M-int8-2026-02-09`, ~32MB; RTF docs ~0.011 CPU 1 thread; bản 2025-04-20 ~74–259MB): https://k2-fsa.github.io/sherpa/onnx/pretrained_models/offline-transducer/zipformer-transducer-models.html
- **hynt/Zipformer-30M-RNNT-6000h model card** (30M params, ~6000h tiếng Việt, WER VLSP ~8–12%, license `CC-BY-NC-ND-4.0`, inference CPU 12s audio ~0.3s): https://huggingface.co/hynt/Zipformer-30M-RNNT-6000h
- **NghiMe/NghiASR** (ONNX int8 Zipformer streaming, Việt–Anh code-switch, WER 8.22% VietCasual): https://huggingface.co/NghiMe/NghiASR
- **sherpa-onnx-node** (npm addon, prebuilt chủ yếu CPU; CUDA cần build thêm — xem issue #1146): https://github.com/k2-fsa/sherpa-onnx/tree/master/nodejs-addon-examples
- **onnxruntime-node execution providers** (Windows hỗ trợ DirectML/WebGPU; Linux CUDA/TensorRT): https://raw.githubusercontent.com/microsoft/onnxruntime/main/js/node/README.md
- **Vosk Vietnamese** (`vosk-model-small-vn-0.4` 32MB, WER ~15.7% Vivos): https://alphacephei.com/vosk/models
- **electron-builder NSIS/auto-update** (oneClick/perMachine/allowToChangeInstallationDirectory, electron-updater): https://www.electron.build/nsis

---

**File audit này chỉ tạo mới:** `SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md` — Rev 2 chỉ cập nhật tài liệu này, không sửa/xóa source, DB, audio hay `.env`.
