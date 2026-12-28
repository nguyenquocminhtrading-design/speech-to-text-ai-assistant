# Xác minh Phase 3 — STT provider chain + GPU faster-whisper + Zipformer CPU — 2026-12-28

- **Người thực hiện:** DeepSeek V4.1 Flash (OpenCode)
- **Phạm vi:** Phase 3 Rev 2
- **An toàn dữ liệu:** Không chạm `backend/database.db`, audio thật, `.env`; test dùng DB/audio tạm.

## Thay đổi mã nguồn

- **`backend/stt_providers.py` (mới):**
  - `GroqWhisperProvider`: chain `whisper-large-v3-turbo → whisper-large-v3` (`STT_GROQ_MODELS`), retry `STT_MAX_RETRIES`, đọc `Retry-After` nếu có, backoff có jitter; lỗi 401/403 dừng nhanh; lỗi 404/model_not_found chuyển model kế.
  - `LocalFasterWhisperProvider`: GPU-first (`LOCAL_WHISPER_DEVICE=auto`), `int8_float16` trên CUDA / `int8` CPU, model mặc định `small` (`LOCAL_WHISPER_MODEL`), lazy import, cache model, tự fallback CUDA→CPU khi CUDA init/OOM lỗi; đăng ký DLL dirs của pip `nvidia-*` trên Windows trước khi import CTranslate2.
  - `LocalZipformerProvider`: sherpa-onnx `OfflineRecognizer.from_transducer` với zipformer-vi-30M int8, CPU, chia chunk 28s, đọc audio bằng `soundfile`, trích timestamps/tokens; offline, non-Whisper.
  - `transcribe_chunk_with_fallback`: thử provider theo `STT_PROVIDER_ORDER` (mặc định `groq,local_whisper,local_zipformer`), bỏ qua provider unavailable/lỗi/không có text; nếu tất cả trả rỗng → trả kết quả rỗng; nếu tất cả lỗi → `TranscriptionUnavailable`.
  - `get_stt_health()`: trả order, groq configured/models, GPU (nvidia-smi/cupti count), local_whisper status (installed/model/model_cached/device/compute_type/cuda count), local_zipformer status; không lộ secret.
- **`backend/stt_service.py`:** `transcribe_audio_file` dùng provider chain thay vì Groq-only; checkpoint từng chunk ra `<audio>.stt_progress.json` (key source_size/source_mtime/chunk index), retry bỏ qua chunk đã xong; xóa checkpoint khi thành công; trả thêm `provider_used`, `device_used`; chỉ sleep 4s giữa các chunk nếu provider là Groq.
- **`backend/audio_service.py`:** `split_audio_file` đổi từ `-c copy` sang re-encode chính xác (`-i input -ss ... -t ... -ac 1 -ar 16000 -c:a libmp3lame -b:a 32k`); offset cộng dồn theo duration thực (ffprobe) thay vì `this_chunk_len`.
- **`backend/database.py`:** thêm cột `provider_used`, `device_used` + migration.
- **`backend/main.py`:** `/health` trả chi tiết `data_dir_writable` + `stt` health; `process_transcription` lưu `provider_used`/`device_used`; `serialize` trả 2 field này.
- **`frontend_v2/src/components/MeetingDetail.js`:** metadata hiển thị `provider_used/device_used` cạnh ngôn ngữ.
- **Scripts mới:** `scripts/download_local_model.py` (tải zipformer tar.bz2 / faster-whisper HF snapshot), `scripts/benchmark_stt.py` (benchmark provider, ghi `reports/benchmark-gpu.md`), `backend/requirements-stt-local.txt`.
- **Tests mới:** `backend/tests/test_stt_providers.py` (fallback/empty/unavailable/health/checkpoint), `backend/tests/test_audio_chunking.py` (offset thực). Tổng test: 17 passed.
- **Môi trường (đã cài để GPU chạy được):** `nvidia-cublas-cu12 12.9.2.10`, `nvidia-cudnn-cu12 9.29.0.40`, `nvidia-cuda-nvrtc-cu12 12.9.86` vào system Python; tải model Zipformer 32.3MB vào `backend/data/models/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09/`.

> Lưu ý: `backend/.env.example` không sửa được do host chặn quyền edit file `.env*`; biến môi trường mới được ghi trong báo cáo này và cần bổ sung thủ công vào `.env.example` (không bắt buộc để chạy mặc định).

## Command + kết quả thực tế

```text
python -m pytest backend/tests -q
17 passed, 1 warning in 11.27s

python -m py_compile backend/main.py backend/stt_service.py backend/stt_providers.py backend/audio_service.py backend/database.py
PYCOMPILE_EXIT=0

cd frontend_v2; npx eslint src --rule "no-undef:error"
no-undef: []  (15 lỗi hooks/refs + 2 warning pre-existing; không có no-undef)
```

### Benchmark thực tế trên laptop (RTX 3050 Laptop 4GB, Ryzen 5 5625U, 16GB RAM)

Audio mẫu: `test_wavs/0.wav` dài 3.74s (tiếng Việt). Chi tiết trong `reports/benchmark-gpu.md`.

| Provider | Model | Device | Compute | Load + transcribe lần 1 (RTF) | Lần 2 (đã warm) | RTF warm | GPU dùng |
|---|---|---|---|---|---:|---:|---|
| local_zipformer | zipformer-vi-30M-int8 | cpu | - | 1.692s (0.452) | 0.060s | **0.016** | 0 MB |
| local_whisper | base | **cuda** | int8_float16 | 3.053s (0.816) | 0.339s | **0.091** | ~209 MB VRAM |

- Trước khi cài wheels CUDA: faster-whisper tự fallback CPU (`int8`) do thiếu `cublas64_12.dll`; sau khi cài wheels + đăng ký DLL dirs → chạy CUDA thật (`device=cuda`, compute_type `int8_float16`).
- Tích hợp thật qua `transcribe_audio_file` với `STT_PROVIDER_ORDER=local_zipformer`:
  `PROVIDER: local_zipformer | DEVICE: cpu | TEXT: RỒI CŨNG HỖ TRỢ CHO LÂU LÂU CŨNG CHO GẠO CHO NÀY KIA | SEGMENTS: [{'start': 0.0, 'end': 3.28, ...}]`.

## Acceptance Phase 3

| Hạng mục | Kết quả | Bằng chứng |
|---|---|---|
| Provider chain Groq → local GPU → Zipformer, fallback khi lỗi/unavailable/empty | PASS | `test_stt_providers.py` 5 test |
| Local faster-whisper chạy CUDA thật trên RTX 3050; fallback CPU khi lỗi CUDA | PASS | benchmark 2 lần; trước khi cài DLL đã fallback CPU thành công |
| Zipformer-vi-30M int8 CPU chạy offline, có segments/timestamp | PASS | benchmark + tích hợp `transcribe_audio_file` |
| Checkpoint/resume chunk dài | PASS | `test_transcribe_audio_file_uses_provider_chain_and_checkpoint` (chunk 0 không gọi lại) |
| Split audio offset thực, không `-c copy` | PASS | `test_split_audio_file_offsets_follow_actual_durations` |
| `/health` chi tiết GPU/model, không lộ secret | PASS | `test_stt_health_shape_without_secrets` |
| MeetingDetail hiển thị provider/device | PASS (code) | `MeetingDetail.js` sửa metadata; eslint no-undef 0 |
| Benchmark GPU thực tế | PASS | `reports/benchmark-gpu.md` (base GPU RTF 0.091 warm, 209MB VRAM) |

## Residual / chưa test

- Chưa tải/benchmark `small`/`medium` (mới benchmark `base` đã cache; `small` là default sẽ tự tải khi dùng nếu chưa có hoặc user chạy `scripts/download_local_model.py --provider faster-whisper --model small`).
- Chưa test fallback CUDA OOM thật (đã test fallback khi thiếu DLL trước khi cài wheels).
- Chưa test Groq 429/404 thật (test dùng fake provider; tránh tốn quota/key).
- Chưa test WebSocket/frontend end-to-end với mic thật (thuộc Phase 5).
- `backend/.env.example` chưa cập nhật do host chặn edit `.env*`.
- `stt_service.py` vẫn giữ hàm cũ `_transcribe_single_audio_file` không dùng (không ảnh hưởng chạy; có thể dọn Phase 5).
