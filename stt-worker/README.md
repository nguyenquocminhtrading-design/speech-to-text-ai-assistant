# stt-worker — Local STT sidecar (Phase 6C)

HTTP sidecar Python độc lập cho STT local, bind **loopback only** (`127.0.0.1:8765` mặc định).
Node backend (`server/src/services/stt/localWorkerClient.ts`) gọi `GET /health` + `POST /transcribe`.
Provider chain trong worker: **faster-whisper (GPU-first, CUDA→CPU fallback)** → **Zipformer-vi-30M int8 (sherpa-onnx, CPU)**.

## Cấu trúc

| File | Vai trò |
|---|---|
| `worker.py` | HTTP server (`http.server.ThreadingHTTPServer`), routes `/health`, `/transcribe`, `/warmup`, `/unload`, JSON logging, auth token tùy chọn |
| `config.py` | Đọc env → `WorkerConfig` (validate host loopback, port, device, compute type, provider order) |
| `model_manager.py` | Định vị model dir, kiểm tra `model_cached`, resolve local faster-whisper dir, SHA-256 helper |
| `providers/faster_whisper_gpu.py` | Port `LocalFasterWhisperProvider` từ Phase 3 + `register_cuda_dll_dirs()`, override model/device/compute per-request, fallback CUDA→CPU khi load/transcribe lỗi (kể cả OOM) |
| `providers/sherpa_zipformer.py` | Port `LocalZipformerProvider` (sherpa-onnx, chunk 28s, timestamps/tokens, CPU) |
| `providers/__init__.py` | Registry provider + `transcribe_with_fallback`, `warmup_provider`, `unload_all` |
| `download_models.py` | Tải/verify model: Zipformer (resume HTTP Range + SHA-256 file), faster-whisper (HF hub resume/verify) |
| `requirements.txt` / `requirements-gpu.txt` | Pin phiên bản CPU/base và GPU (nvidia CUDA wheels) |
| `build.ps1` | PyInstaller onefile/onedir → `dist/stt-worker.exe` (tùy chọn `-IncludeCuda`) |
| `tests/test_worker.py` | 29 tests (unittest/pytest): protocol, validation, auth, fallback, provider logic, resume download, Zipformer thật |

## Chạy dev

```powershell
# Cài dependency (system Python 3.13; GPU cần thêm requirements-gpu.txt)
python -m pip install -r stt-worker/requirements.txt
python -m pip install -r stt-worker/requirements-gpu.txt   # tùy chọn cho CUDA

# Tải model (một lần; offline sau đó)
python stt-worker/download_models.py --provider zipformer
python stt-worker/download_models.py --provider faster-whisper --model base
python stt-worker/download_models.py --verify-only --provider all --model base

# Chạy worker
python stt-worker/worker.py
# hoặc chỉ định port
python stt-worker/worker.py --port 18765
```

Kiểm tra nhanh:

```powershell
Invoke-RestMethod http://127.0.0.1:8765/health | ConvertTo-Json -Depth 5
```

## Biến môi trường

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `STT_WORKER_HOST` | `127.0.0.1` | Chỉ chấp nhận `127.0.0.1` / `localhost` (validate, từ chối host khác) |
| `STT_WORKER_PORT` | `8765` | Port HTTP |
| `STT_WORKER_TOKEN` | rỗng | Nếu set: bắt buộc header `x-stt-token: <token>` hoặc `Authorization: Bearer <token>` cho `POST /transcribe`, `/warmup`, `/unload`; `GET /health` luôn mở. Khi không set → tương thích client hiện tại (client chưa gửi token) |
| `STT_WORKER_PROVIDER_ORDER` | `local_whisper,local_zipformer` | Thứ tự fallback trong worker |
| `STT_WORKER_ALLOW_DOWNLOAD` | `0` | `1` cho phép faster-whisper tự tải model khi thiếu (mặc định chỉ dùng model đã cache/local) |
| `STT_WORKER_MODELS_DIR` | — | Override root chứa models (ưu tiên cao nhất) |
| `LAXIS_DATA_DIR` | — | Root dữ liệu app → model ở `<LAXIS_DATA_DIR>/models` |
| `LOCAL_WHISPER_MODEL` | `small` | Model faster-whisper mặc định; nếu chưa cache và `base` đã cache → tự dùng `base` (trừ khi request chỉ định `model`) |
| `LOCAL_WHISPER_MODEL_DIR` | — | Thư mục chứa model faster-whisper (`<dir>/faster-whisper-<model>` hoặc HF cache layout) |
| `LOCAL_WHISPER_DEVICE` | `auto` | `auto` (CUDA nếu có) / `cuda` / `cpu` |
| `LOCAL_WHISPER_COMPUTE_TYPE` | `auto` | `auto` → `int8_float16` trên CUDA, `int8` trên CPU |
| `LOCAL_WHISPER_BEAM_SIZE` | `5` | beam size |
| `LOCAL_WHISPER_CPU_THREADS` | `6` | cpu threads cho faster-whisper |
| `LOCAL_WHISPER_VAD_FILTER` | `1` | bật VAD filter |
| `LOCAL_WHISPER_NUM_WORKERS` | `1` | num_workers CTranslate2 |
| `LOCAL_ZIPFORMER_MODEL` | `sherpa-onnx-zipformer-vi-30M-int8-2026-02-09` | tên model Zipformer |
| `LOCAL_ZIPFORMER_MODEL_DIR` | — | thư mục model Zipformer (chứa `encoder.int8.onnx`, `decoder.onnx`, `joiner.int8.onnx`, `tokens.txt`) |
| `LOCAL_ZIPFORMER_NUM_THREADS` | `4` | threads sherpa-onnx |
| `LOCAL_ZIPFORMER_CHUNK_SECONDS` | `28` | độ dài chunk (giây) cho audio dài |
| `NVIDIA_DLL_DIRS` | — | danh sách thư mục chứa DLL CUDA bổ sung (phân tách bằng `;`) |
| `HF_HOME` / `HUGGINGFACE_HUB_CACHE` | `~/.cache/huggingface` | cache faster-whisper khi không có model local |

### Đường dẫn model

Thứ tự tìm model (`model_manager.py`):

1. `STT_WORKER_MODELS_DIR`
2. `LAXIS_DATA_DIR/models`
3. Dev fallback: `<project>/backend/data/models` (nếu tồn tại)
4. `<thư mục chứa exe>/models`

Ngoài ra `LOCAL_WHISPER_MODEL_DIR` / `LOCAL_ZIPFORMER_MODEL_DIR` override riêng từng provider.
`faster-whisper` còn tìm trong HuggingFace cache (`models--Systran--faster-whisper-<model>`).

## HTTP protocol

### `GET /health`

Không cần token. Trả 200 JSON (khớp `localWorkerClient.ts` + `server/src/services/stt/index.ts`):

```json
{
  "status": "ok",
  "ok": true,
  "ready": true,
  "version": "1.0.0",
  "device": "cuda",
  "compute_type": "int8_float16",
  "cuda": {"available": true, "device_count": 1},
  "gpu": {"available": true, "name": "NVIDIA GeForce RTX 3050 Laptop GPU", "vram_total_mb": 4096, "vram_free_mb": 3900},
  "local_whisper": {
    "installed": true, "model": "small", "model_cached": false,
    "effective_model": "base", "effective_model_cached": true,
    "device": "cuda", "compute_type": "int8_float16", "cuda_device_count": 1,
    "loaded": false, "loaded_models": []
  },
  "local_zipformer": {
    "installed": true, "model": "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09",
    "model_cached": true, "model_dir": "...", "missing_files": [],
    "loaded": false
  },
  "loaded_models": [],
  "models_dir": "...",
  "provider_order": ["local_whisper", "local_zipformer"]
}
```

Ghi chú tương thích:
- `server` đọc `gpu.{available,name,vram_total_mb,vram_free_mb}`, `local_whisper.{installed,model,model_cached,device,compute_type,cuda_device_count}`, `local_zipformer.{installed,model,model_cached,model_dir}` → worker trả đúng các field này.
- Worker trả thêm `ok/ready/version/device/compute_type/cuda/effective_model/loaded/loaded_models/missing_files/providers/provider_order/models_dir/allow_download` (client bỏ qua field lạ).
- Không bao giờ trả token hay secret trong `/health` hoặc log.

### `POST /transcribe`

Request JSON:

```json
{
  "audioPath": "C:/path/chunk.mp3",
  "language": "vi",
  "prompt": "Đây là transcript cuộc họp...",
  "vocabularyHint": "API, backend, sprint",
  "model": "base",
  "device": "cuda",
  "computeType": "int8_float16",
  "provider": "auto"
}
```

- Bắt buộc: `audioPath` (file tồn tại, không rỗng). `language` ∈ `vi|en|auto` (mặc định `auto`).
  `prompt` ≤ 4000 ký tự, `vocabularyHint` ≤ 2000 ký tự (nối vào prompt nếu có).
- Tùy chọn: `model` (chỉ `A-Za-z0-9._-/`, không `..`), `device` ∈ `auto|cuda|cpu`,
  `computeType` ∈ `auto|int8|int8_float32|int8_float16|int8_bfloat16|int16|float16|float32|bfloat16`,
  `provider` ∈ `auto|local_whisper|local_zipformer` (`auto` = chain theo `STT_WORKER_PROVIDER_ORDER`;
  chỉ định provider = chỉ chạy provider đó, không fallback).
- Body tối đa 1 MB. Worker xử lý tuần tự từng request transcribe (1 lock) để tránh OOM VRAM 4GB.

Response 200 JSON:

```json
{
  "ok": true,
  "text": "nội dung",
  "segments": [{"start": 0.0, "end": 3.74, "text": "nội dung", "speaker": "Speaker 1"}],
  "language": "vi",
  "provider": "local_whisper",
  "model": "base",
  "device": "cuda",
  "computeType": "int8_float16",
  "elapsedMs": 342
}
```

- `faster-whisper` tự xử lý audio dài (long-form nội bộ); `Zipformer` tự chia chunk 28s và cộng offset timestamp.
- `segments[].speaker` mặc định `"Speaker 1"` (khớp parser của `LocalWorkerClient`).
- Lỗi: HTTP 400 (input sai), 401 (sai/thiếu token khi bật `STT_WORKER_TOKEN`), 404, 405, 411, 413,
  500 (provider lỗi), 503 (không provider nào khả dụng/thiếu model) — body luôn `{"error": "..."}` (đã cắt ngắn, không lộ secret).

### `POST /warmup`

Body tùy chọn `{}` hoặc `{"provider": "local_zipformer", "model": "...", "device": "cuda", "computeType": "int8_float16"}`.
Không chỉ định provider → warm provider đầu tiên khả dụng theo `STT_WORKER_PROVIDER_ORDER`.
Trả `{"ok": true, "provider": "...", "model": "...", "device": "...", "compute_type": "...", "elapsedMs": ...}`.

### `POST /unload`

Giải phóng model đã load (whisper + zipformer). Trả `{"ok": true, "unloaded": ["local_whisper", "local_zipformer"], "loaded_models": []}`.

## Fallback & xử lý lỗi

- `device=auto`: `cuda` nếu `ctranslate2.get_cuda_device_count() > 0`, ngược lại `cpu`.
- `compute_type=auto`: `int8_float16` (CUDA) / `int8` (CPU).
- Nếu load model CUDA lỗi hoặc transcribe trên CUDA lỗi/OOM → xóa cache model CUDA, thử lại `cpu/int8`.
- Nếu `local_whisper` vẫn lỗi/không khả dụng (thiếu model, chưa cài) → chain thử `local_zipformer` (nếu đủ 4 file model và `sherpa_onnx`).
- Không tự tải model trong request trừ khi `STT_WORKER_ALLOW_DOWNLOAD=1`; thiếu model trả lỗi hướng dẫn chạy `download_models.py`.
- Không load 2 model whisper cùng lúc trên GPU (cache key `(model, device, compute, model_dir)`); `unload` xóa hết.

## Test

```powershell
python -m pytest stt-worker/tests -q
# hoặc
python -m unittest discover -s stt-worker/tests -p "test_*.py"
```

Bao gồm: health shape, validation errors, token auth, body limit, fallback chain, explicit provider,
warmup/unload, config validation, model manager paths/cache, CUDA→CPU fallback (mock model), download resume/checksum (local HTTP server), và 1 test Zipformer thật nếu model + `test_wavs/0.wav` có sẵn (tự skip nếu thiếu).

## Build `stt-worker.exe`

```powershell
python -m pip install pyinstaller
powershell -ExecutionPolicy Bypass -File stt-worker\build.ps1
# output: stt-worker\dist\stt-worker.exe (onefile)

# GPU pack nhúng kèm cuBLAS/cuDNN/NVRTC (~+1.8GB):
powershell -ExecutionPolicy Bypass -File stt-worker\build.ps1 -IncludeCuda

# Fallback nếu onefile quá lớn/chậm hoặc lỗi:
powershell -ExecutionPolicy Bypass -File stt-worker\build.ps1 -Mode onedir
```

- Mặc định exe **không nhúng CUDA DLL** (nhẹ hơn); GPU hoạt động nếu DLL CUDA có sẵn trong `nvidia/*/bin` cạnh exe / `_MEIPASS` / `NVIDIA_DLL_DIRS` / system PATH. Không có CUDA → tự fallback CPU (faster-whisper `int8`) hoặc Zipformer.
- Exe nhận cùng biến môi trường như bản Python; không cần Python trên máy đích. Cần `models/` (Zipformer tối thiểu) đặt theo đường dẫn ở trên — truyền `LAXIS_DATA_DIR`, `STT_WORKER_MODELS_DIR` hoặc đặt `models/` cạnh exe.
- Build artifacts (`build/`, `dist/`, `*.spec`, `models/`) đã nằm trong `.gitignore` gốc; **không commit model weights**.

Chạy thử exe:

```powershell
$env:STT_WORKER_PORT = "18766"
$env:LAXIS_DATA_DIR = "C:\path\to\data"   # chứa models\sherpa-onnx-zipformer-... hoặc đặt LOCAL_ZIPFORMER_MODEL_DIR
.\stt-worker\dist\stt-worker.exe
Invoke-RestMethod http://127.0.0.1:18766/health | ConvertTo-Json -Depth 5
```

## Model download / verify

```powershell
# Zipformer (mặc định vào LAXIS_DATA_DIR/models hoặc backend/data/models khi dev)
python stt-worker/download_models.py --provider zipformer
# Zipformer archive checksum tùy chọn; resume dùng file .part + HTTP Range; verify SHA-256 4 file sau giải nén
$env:STT_ZIPFORMER_ARCHIVE_SHA256 = "<sha256-neu-co>"
python stt-worker/download_models.py --provider zipformer --archive-sha256 "<sha256>"

# faster-whisper: mặc định dùng HuggingFace cache (tái sử dụng model đã cache)
python stt-worker/download_models.py --provider faster-whisper --model base
# hoặc tải vào models dir của app (cùng chỗ worker tìm):
python stt-worker/download_models.py --provider faster-whisper --model base --models-dir "D:\LaxisAssistant\models"

# Offline/verify (không cần mạng nếu đã cache)
python stt-worker/download_models.py --verify-only --provider all --model base
python stt-worker/download_models.py --provider faster-whisper --model base --offline
```

- Zipformer: so khớp SHA-256 4 file với hash đã pin trong `model_manager.py`; `--skip-checksum` để bỏ qua; archive `.tar.bz2` giữ lại khi extract/verify lỗi, xóa sau khi thành công.
- faster-whisper: `huggingface_hub.snapshot_download` (resume/hash do HF hub đảm bảo), verify đủ `model.bin`, `config.json`, `tokenizer.json`, `vocabulary.txt|json` và in SHA-256 của `model.bin`.

## Benchmark

Số đo thật (RTX 3050 Laptop 4GB, Ryzen 5 5625U, 16GB RAM) nằm trong `reports/benchmark-gpu.md` (mục Phase 6C worker) và `reports/verification-phase6c.md`.
