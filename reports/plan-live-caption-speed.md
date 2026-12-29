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
- **Benchmark stream dài 65 giây (`l2_bench_65s.py`):**
  - `total_partials = 64`, `first_partial_s = 1.54 s`, `max_committed_lines = 10`, `providers = ["local_zipformer"]`.
  - Nhịp cập nhật ổn định O(1): early (0–15s) `993 ms`, mid (25–40s) `1024 ms`, late (55–65s) `1017 ms`.
