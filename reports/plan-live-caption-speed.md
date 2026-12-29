# Plan & Results: Live Caption Speed Optimization (Phase L0–L4)

## Mục tiêu
- Caption đầu tiên xuất hiện `<= 1.5–2s` sau khi bắt đầu ghi âm.
- Nhịp cập nhật `~0.5–1s`, không giật toàn bộ đoạn văn dài.
- Độ trễ **O(1)** theo độ dài cuộc họp (không tăng khi ghi `>= 60s`).
- Không dùng Web Speech API; final transcript (`recording.webm` -> `local_whisper` CPU) và AI insights giữ nguyên chất lượng.

## Phase L0 — Kiểm tra model & Benchmark baseline
- **Model Zipformer (`sherpa-onnx-zipformer-vi-30M-int8-2026-02-09`):** `stt-worker/providers/sherpa_zipformer.py` dùng `sherpa_onnx.OfflineRecognizer.from_transducer` (không phải online streaming decoder).
- **Benchmark CPU trên `stt-worker.exe` (warmed up):**
  - `local_zipformer`: warmup `3681 ms`; 1.5s -> `205 ms`, 3.0s -> `95 ms`, 10.0s -> `309 ms`, 60.0s -> `2705 ms`.
  - `local_whisper` (`int8` CPU): warmup `1566 ms`; 1.5s -> `15010 ms`, 3.0s -> `11186 ms`, 10.0s -> `12246 ms`, 60.0s -> `67609 ms`.
- **Kết luận kiến trúc:** Không snapshot toàn bộ `recording.webm` + chạy `ffmpeg` mỗi 2.8s (`O(n^2)`). Thay vào đó, stream trực tiếp **16kHz mono PCM16** từ `AudioWorklet` theo chunk 0.5s qua WS, ghép WAV 44-byte trong RAM/temp (bỏ qua `ffmpeg`), và transcribe cửa sổ trượt tối đa `6s` (commit mỗi 6s, hard cap 8s) bằng `local_zipformer` (pre-warmed khi tạo live session).

## Phase L1 — Client AudioWorklet PCM Tap (`frontend_v2`)
- Tạo `frontend_v2/src/lib/pcm-tap.ts`: `LaxisPcmTapProcessor` resample về 16kHz mono Int16 và emit chunk `8000` samples (`0.5s` / `16,000` bytes).
- Cập nhật `frontend_v2/src/hooks/use-recorder.ts`:
  - Gửi `{ type: 'pcm', sequence, sampleRate: 16000 }` + binary PCM song song với `MediaRecorder` WebM (`audio`).
  - Nhận `{ type: 'partial', text, committedLines, interim }` cập nhật `finalLines` + `interimText` mượt mà; giữ fallback nếu `AudioWorklet` không khả dụng.

## Phase L2 — Server Sliding-Window Partial STT (`server`)
- Tạo `server/src/services/live-partial.ts`: `buildWavBuffer` (44-byte WAV header) và `PcmPartialAccumulator` (cửa sổ trượt 6s -> commit line, hard cap 8s).
- Cập nhật `server/src/services/stt/localWorkerClient.ts`: thêm `warmup(provider?)`.
- Cập nhật `server/src/routes/live.ts`:
  - Pre-warm `local_zipformer` bất đồng bộ khi `POST /api/live-sessions` (`language !== 'en'`).
  - Nhận frame `pcm` riêng biệt (không ghi vào `recording.webm`), throttle `650 ms`, timeout `10s`, không fallback sang `local_whisper` khi `local_zipformer` trả chuỗi rỗng (im lặng), giữ fallback WebM snapshot nếu client không gửi PCM.

## Phase L3 — Kết quả kiểm thử & Benchmark sau tối ưu
- **Unit/Integration/Build:**
  - `server`: `9` test files, `57` tests passed (`npm test`), `typecheck` & `build` PASS.
  - `frontend_v2`: `3` tests passed, `tsc --noEmit` & `eslint` & `next build` PASS.
- **Playwright E2E (`laxis_ui_final.py`, 10s fake mic WAV):**
  - Trước tối ưu (WebM snapshot, commit `83b3722`): `first_partial_ms = 2810 ms`, `partial_count = 3`.
  - Sau tối ưu (PCM AudioWorklet + sliding window): `first_partial_ms = 1533 ms`, `partial_count = 8` (`local_zipformer`), `still_placeholder = false`, `live_panel_has_partial_text = true`, `console_errors = []`, `completed = true`, `local_whisper / cpu`, insights OK.
## Phase L4 — Chuyển sang Groq-first + Fallback local (O(1))
- **Final transcript (`desktop/src/main.ts`):** Đổi default `STT_PROVIDER_ORDER='groq,local_worker'` (vẫn cho env override).
- **Live caption Groq-first (`server/src/services/stt/groq.ts`, `server/src/services/live-partial.ts`, `server/src/routes/live.ts`):**
  - `selectPartialProviders(language)`: `['groq', 'local_zipformer']` (`vi`/`auto`) hoặc `['groq', 'local_whisper']` (`en`).
  - `GroqWhisperProvider`: hỗ trợ `timeoutMs` (`9s`), `maxRetries` (`1` cho live partial), và MIME `audio/wav` cho WAV snapshot.
  - Anti-429 & O(1) window: cửa sổ trượt `4s` (commit mỗi 4s, hard cap 8s), `PCM_MIN_BYTES=1.0s`, throttle Groq `1600 ms` + bước `1.5s` audio mới; nếu Groq lỗi/429/401 thì đặt cooldown (`30s` cho lỗi tạm thời, vĩnh viễn trong phiên cho lỗi auth) và fallback ngay sang `local_zipformer` (`650 ms` throttle, pre-warmed khi mở session).
- **Kết quả đo thực tế (`verify_groq_first_e2e.py` & `laxis_ui_final.py`):**
  - **Playwright Live UI (10s fake mic, Groq-first):** `first_partial_ms = 2181 ms`, `partial_count = 4`, `provider = "groq"`, `still_placeholder = false`, `console_errors = []`, sau stop `completed = true`, `groq / cloud`, insights OK.
  - **Upload 2x WAV + `/ask`:** Upload 1 `11108 ms`, Upload 2 `1616 ms`, `has_summary = true`, `ask_ok = true`.
  - **Stream 60s Groq-first:** `total_partials = 29`, `first_partial_s = 2.11 s`, early cadence `~2.0 s` (`groq`); khi gặp rate-limit ở cuối phiên tự động chuyển sang `local_zipformer` với cadence `~1.0 s` (`55.21 -> 60.32 s`), không treo.
  ## Phase L5 — Tinh gọn (bỏ Voice Keyboard & `local_whisper`, chỉ giữ `local_zipformer` + Portable)
- **Đã bỏ:**
  - Trang `"Bàn phím giọng nói"` (`VoiceKeyboardView.tsx`, `types/speech.ts`, nav item `'keyboard'`).
  - Provider `local_whisper` / `faster-whisper` (`stt-worker/providers/faster_whisper_gpu.py`, env `LOCAL_WHISPER_*`, card Local Whisper trong Settings, `selectPartialProviders('en')` chỉ dùng `['groq']`).
  - Target `nsis` trong `desktop/electron-builder.yml` và `desktop/build-installer.ps1` (chỉ đóng gói `Laxis-Portable-${version}.${ext}`).
- **Dung lượng `stt-worker` onedir:** Giảm từ `294.2 MB` xuống còn **`136.1 MB`** (`stt-worker.exe` `18.9 MB`).
- **Verify sau tinh gọn:**
  - `stt-worker` pytest: `22 passed, 24 subtests passed`.
  - `server` vitest: `59 passed` (`9` files), `typecheck` & `build` PASS.
  - `frontend_v2`: `3` tests passed, `tsc --noEmit`, `eslint`, `next build` PASS.
  - Playwright UI: `has_keyboard_nav=false`, `has_groq_api_usage=true`, `has_120_limit=true`, `settings_has_local_whisper=false`, `first_partial_ms=2199 ms`, `groq / cloud`, insights OK, `console_errors=[]`.
  - `verify_groq_first_e2e.py`: Upload Groq 2x (`1641 ms`, `1942 ms`), `ask_ok=true`, stream 60s `35` partials (`first_partial_s=1.98s`), fallback `local_zipformer` upload `723 ms` & live `first_partial_s=1.67s`.


