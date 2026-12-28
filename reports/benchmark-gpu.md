# Benchmark STT (local)

- Thời điểm: 2026-12-28T18:29:02
- Audio: `C:\Users\Acer\Desktop\My carrer\speech to text\backend\data\models\sherpa-onnx-zipformer-vi-30M-int8-2026-02-09\test_wavs\0.wav` (3.74s)

| Provider | Model | Device | Compute | Audio (s) | Elapsed (s) | RTF | Chars | GPU before → after |
|---|---|---|---|---:|---:|---:|---:|---|
| local_zipformer | sherpa-onnx-zipformer-vi-30M-int8-2026-02-09 | cpu | cloud | 3.74 | 1.692 | 0.4523 | 52 | NVIDIA GeForce RTX 3050 Laptop GPU, 0 MiB, 4096 MiB → NVIDIA GeForce RTX 3050 Laptop GPU, 0 MiB, 4096 MiB |
| local_zipformer | sherpa-onnx-zipformer-vi-30M-int8-2026-02-09 | cpu | cloud | 3.74 | 0.06 | 0.016 | 52 | NVIDIA GeForce RTX 3050 Laptop GPU, 0 MiB, 4096 MiB → NVIDIA GeForce RTX 3050 Laptop GPU, 0 MiB, 4096 MiB |
| local_whisper | base | cuda | int8_float16 | 3.74 | 3.053 | 0.8164 | 57 | NVIDIA GeForce RTX 3050 Laptop GPU, 0 MiB, 4096 MiB → NVIDIA GeForce RTX 3050 Laptop GPU, 209 MiB, 4096 MiB |
| local_whisper | base | cuda | int8_float16 | 3.74 | 0.339 | 0.0908 | 57 | NVIDIA GeForce RTX 3050 Laptop GPU, 209 MiB, 4096 MiB → NVIDIA GeForce RTX 3050 Laptop GPU, 209 MiB, 4096 MiB |

Ghi chú: số đo thực tế trên máy chạy benchmark; RTF = elapsed / audio_duration (thấp hơn = nhanh hơn).

## Phase 6C — `stt-worker` HTTP sidecar (đo thực tế 2026-12-28)

- Môi trường: Windows, system Python 3.13.0, faster-whisper 1.2.1 / ctranslate2 4.8.1 / sherpa-onnx 1.13.2, RTX 3050 Laptop GPU 4GB (nvidia-smi: 4096 MiB), Ryzen 5 5625U, 16GB RAM.
- Cách đo: chạy `python stt-worker/worker.py --port 18765`, gọi HTTP thật `POST /transcribe`; VRAM đọc bằng `nvidia-smi --query-gpu=memory.used,memory.total` trước/sau mỗi request (toàn GPU, nền ~39 MiB).
- Audio ngắn: `backend/data/models/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09/test_wavs/0.wav` (3.74s, tiếng Việt). Audio 30s: ghép lặp từ chính wav mẫu (`tmp/phase6c_30s.wav`, đã xóa sau khi đo).

| Lần chạy | Provider | Model | Device / Compute | Audio (s) | Elapsed HTTP (s) | Worker elapsedMs | RTF | Chars | Segments | VRAM used before → after (MiB) |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| Zipformer cold (load+run) | local_zipformer | zipformer-vi-30M-int8 | cpu / - | 3.74 | 1.316 | 1279 | 0.352 | 52 | 1 | 39 → 39 |
| Zipformer warm | local_zipformer | zipformer-vi-30M-int8 | cpu / - | 3.74 | 0.086 | 60 | 0.0231 | 52 | 1 | 39 → 39 |
| Whisper base cold (model auto: small chưa cache → base) | local_whisper | base | cuda / int8_float16 | 3.74 | 2.459 | 2457 | 0.6575 | 57 | 1 | 39 → 248 |
| Whisper base warm | local_whisper | base | cuda / int8_float16 | 3.74 | 0.296 | 274 | 0.0793 | 57 | 1 | 248 → 248 |
| Whisper base 30s | local_whisper | base | cuda / int8_float16 | 30.0 | 0.344 | 342 | 0.0115 | 45 | 1 | 248 → 248 |
| Whisper base 30s lần 2 | local_whisper | base | cuda / int8_float16 | 30.0 | 0.321 | 318 | 0.0107 | 45 | 1 | 248 → 248 |
| Zipformer 30s CPU | local_zipformer | zipformer-vi-30M-int8 | cpu / - | 30.0 | 0.661 | 658 | 0.022 | 423 | 2 | 248 → 248 |

- `small` chưa được tải trong Phase 6C nên các số Whisper ở trên là model `base` (141 MB trong HF cache); worker chọn `effective_model=base` khi default `small` chưa cache. Chưa có số đo `small`/GPU.
- Whisper base GPU dùng ~209–248 MiB VRAM khi chạy (không OOM trên GPU 4GB).
- Mục tiêu RTF < 0.2 cho audio 30s tiếng Việt: đạt ở cả base GPU (0.011 warm) và Zipformer CPU (0.022).
- Text mẫu: Zipformer → "RỒI CŨNG HỖ TRỢ CHO LÂU LÂU CŨNG CHO GẠO CHO NÀY KIA"; Whisper base warm → "và cũng hỗ trợ, cho lâu lâu, cũng cho dạo, cho này chuyện".