# Xác minh Phase 6C — `stt-worker` GPU sidecar + model manager

- **Ngày:** 2026-12-28
- **Người thực hiện:** Hub implementer (subagent) — DeepSeek V4.1 Flash
- **Mục đích:** Xác minh Phase 6C (Rev 2) trong `SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md`: tạo `stt-worker/` (HTTP localhost sidecar cho faster-whisper GPU + Zipformer CPU), model manager, downloader (checksum/resume/offline), build `stt-worker.exe`, tests, verify với Node `LocalWorkerClient`, benchmark thực tế.
- **Phạm vi:** Chỉ tạo file trong `stt-worker/`, cập nhật `.gitignore` gốc (ignore build artifact), `reports/benchmark-gpu.md`, và báo cáo này. **Không** sửa `backend/`, `frontend_v2/`, `server/`, `desktop/`, `launcher.py`, DB thật (`backend/database.db`), audio thật, `.env*`; **không** gọi Groq; **không** commit/push.
- **Trạng thái:** _(cập nhật sau khi build exe xong)_

---

## 1. Files tạo mới / sửa

**Mới trong `stt-worker/`:**
- `worker.py` — HTTP server stdlib `ThreadingHTTPServer`, bind loopback-only (`127.0.0.1`/`localhost`, mặc định 8765); routes `GET /health`, `POST /transcribe`, `POST /warmup`, `POST /unload`; JSON logging; token tùy chọn (`STT_WORKER_TOKEN`, header `x-stt-token` hoặc `Authorization: Bearer`); giới hạn body 1MB; validate input; lock serialize transcribe; graceful shutdown.
- `config.py` — `WorkerConfig.from_env()` validate host/port/device/compute/provider order.
- `model_manager.py` — tìm model dir (`STT_WORKER_MODELS_DIR` > `LAXIS_DATA_DIR/models` > dev `backend/data/models` > `<exe_dir>/models`), `LOCAL_WHISPER_MODEL_DIR` / `LOCAL_ZIPFORMER_MODEL_DIR`, check `model_cached` (local + HF cache snapshot), resolve cách load faster-whisper, SHA-256 helper + pinned hash 4 file Zipformer.
- `providers/base.py` — `ProviderError`, `ProviderUnavailable`.
- `providers/faster_whisper_gpu.py` — port `LocalFasterWhisperProvider` (Phase 3): GPU-first `device=auto` → `int8_float16` CUDA / `int8` CPU, model cache theo `(model, device, compute, model_dir)`, fallback CUDA→CPU khi load hoặc transcribe lỗi/OOM (clear cache + retry CPU), `register_cuda_dll_dirs()` (env `NVIDIA_DLL_DIRS`, `site-packages/nvidia/*/bin`, `_MEIPASS/nvidia/*/bin`, `<exe_dir>/nvidia/*/bin`), `local_files_only` mặc định (không tự tải model trừ env `STT_WORKER_ALLOW_DOWNLOAD=1`), `base` fallback khi default `small` chưa cache, hoặc override `model/device/computeType` theo request.
- `providers/sherpa_zipformer.py` — port `LocalZipformerProvider`: sherpa-onnx `OfflineRecognizer.from_transducer` (encoder/decoder/joiner int8 + tokens), CPU, soundfile + numpy, resample 16k, chunk 28s cộng offset, timestamps/tokens.
- `providers/__init__.py` — `build_providers`, `transcribe_with_fallback` (ProviderUnavailable → 503, ProviderError → 500), `warmup_provider`, `unload_all`.
- `download_models.py` — Zipformer: HTTP Range resume (`.part`) + optional archive SHA-256 + verify SHA-256 4 file đã pin; faster-whisper: `huggingface_hub.snapshot_download` (resume/hash HF hub) + verify file bắt buộc + in sha256 `model.bin`; `--verify-only`, `--offline`, `--models-dir`, `--skip-checksum`.
- `requirements.txt` — pin `faster-whisper==1.2.1`, `ctranslate2==4.8.1`, `sherpa-onnx==1.13.2`, `soundfile==0.14.0`, `numpy==2.1.2`, `huggingface_hub==0.36.2` + ghi chú transitive.
- `requirements-gpu.txt` — `-r requirements.txt` + `nvidia-cublas-cu12==12.9.2.10`, `nvidia-cudnn-cu12==9.29.0.40`, `nvidia-cuda-nvrtc-cu12==12.9.86`.
- `build.ps1` — PyInstaller `--onefile` (mặc định) hoặc `-Mode onedir`; collect data/binaries cho faster_whisper/ctranslate2/sherpa_onnx/onnxruntime/soundfile/av/tokenizers; `-IncludeCuda` tùy chọn nhúng CUDA wheels.
- `README.md` — hướng dẫn chạy dev, env, protocol request/response, model paths, download/offline, build exe, benchmark.
- `tests/test_worker.py` — 29 tests + 24 subtests (unittest, chạy được bằng pytest).

**Sửa ngoài `stt-worker/`:**
- `.gitignore` (root): thêm `stt-worker/build/`, `stt-worker/dist/`, `stt-worker/*.spec`, `stt-worker/models/`, `stt-worker/**/__pycache__/` (không đụng `.env*`).
- `reports/benchmark-gpu.md`: thêm mục Phase 6C worker với số đo thật.
- `reports/verification-phase6c.md`: báo cáo này.

## 2. Protocol khớp Node client (`server/`)

Đọc trước `server/src/services/stt/localWorkerClient.ts` và `server/src/services/stt/index.ts`, `server/src/routes/health.ts` (không sửa server):

| Client/server mong đợi | Worker trả |
|---|---|
| `GET /health` HTTP 200 JSON object | `{status:"ok", ok:true, ready:true, version, device, compute_type, ...}` |
| `workerData.gpu.{available,name,vram_total_mb,vram_free_mb}` | `gpu: {available, name, vram_total_mb, vram_free_mb}` (từ `nvidia-smi`, fallback cuda device count) |
| `workerData.local_whisper.{installed,model,model_cached,device,compute_type,cuda_device_count}` | Có đủ các field này (+ `effective_model`, `effective_model_cached`, `loaded`, `loaded_models`) |
| `workerData.local_zipformer.{installed,model,model_cached,model_dir}` | Có đủ các field này (+ `missing_files`, `num_threads`, `loaded`) |
| `POST /transcribe` body `{audioPath, language, prompt, vocabularyHint}` | Nhận thêm tùy chọn `model?`, `device?`, `computeType?`, `provider?` (không bắt buộc) |
| Response `{text, segments[{start,end,text,speaker}], language, provider, device, model}` | Trả đủ + `ok`, `elapsedMs`, `computeType?` (client bỏ qua field lạ; segment thiếu speaker được worker gán `"Speaker 1"`) |
| `LocalWorkerClient.checkHealth` timeout 1200ms | `/health` chỉ đọc probe env đã cache từ startup + check file/cache nhẹ; không load model |
| Lỗi non-2xx → `SttProviderError("Local STT worker HTTP <status>: <text>")` | Lỗi trả JSON `{"error":"..."}` với 400/401/404/405/411/413/500/503, không lộ token/secret |

Ghi chú: `STT_WORKER_TOKEN` khi set yêu cầu token cho `/transcribe`, `/warmup`, `/unload` (health luôn mở); khi không set (mặc định) tương thích hoàn toàn client hiện tại (client chưa gửi token). Worker không bind ra ngoài loopback (validate host, `create_server` từ chối host khác).

## 3. Kết quả kiểm thử

### 3.1. Unit/integration tests (system Python 3.13.0)

```text
> python -m pytest stt-worker/tests -q
29 passed, 1 warning, 24 subtests passed in 9.15s
```
(_warning duy nhất: pytest không ghi được `.pytest_cache` do quyền host — không ảnh hưởng test._)

Bao gồm: health shape khớp client + fallback shape khi thiếu provider; transcribe success/validation (18 case lỗi 400)/body 413/404/405; token auth (401 thiếu/sai token, `x-stt-token`, Bearer, health không lộ token); fallback whisper→zipformer; all unavailable 503; all fail 500; explicit provider không fallback; warmup/unload; config validation; model manager paths/cache/HF cache; Zipformer thiếu model; device resolve auto/cpu/cuda; CUDA load fail → CPU fallback; CUDA transcribe OOM → CPU fallback; tất cả fail → ProviderError; not installed → ProviderUnavailable; download resume (Range 206, server bỏ qua Range → restart, checksum mismatch giữ `.part`); test Zipformer thật với `test_wavs/0.wav` (health → transcribe → loaded → unload).

```text
> python -m ruff check stt-worker
All checks passed!
```

### 3.2. Chạy worker thật (system Python) + Node `LocalWorkerClient`

- Worker: `python stt-worker/worker.py --port 18765` (bind `127.0.0.1`), log JSON stderr, health trả `device=cuda`, `compute_type=int8_float16`, `cuda={available:true,device_count:1}`, `gpu={name:"NVIDIA GeForce RTX 3050 Laptop GPU", vram_total_mb:4096, vram_free_mb:3924}`, `local_whisper={installed:true, model:"small", model_cached:false, effective_model:"base", effective_model_cached:true, device:"cuda", compute_type:"int8_float16", cuda_device_count:1}`, `local_zipformer={installed:true, model:"sherpa-onnx-zipformer-vi-30M-int8-2026-02-09", model_cached:true, loaded:false}`.
- Node thật (`server/dist/services/stt/localWorkerClient.js` + `server/dist/config.js`, chạy bằng `node tmp/phase6c_node_check.mjs`, script tạm đã xóa):

```text
IS_AVAILABLE true
HEALTH {"available":true,"url":"http://127.0.0.1:18765","status":"ok","device":"cuda","compute_type":"int8_float16","gpu":{"available":true,"name":"NVIDIA GeForce RTX 3050 Laptop GPU","vram_total_mb":4096,"vram_free_mb":3924},"local_whisper":{"installed":true,"model":"small","model_cached":false,"effective_model":"base","effective_model_cached":true,"device":"cuda","compute_type":"int8_float16","cuda_device_count":1,"loaded":false,"loaded_models":[]},"local_zipformer":{"installed":true,"model":"sherpa-onnx-zipformer-vi-30M-int8-2026-02-09","model_cached":true,"model_dir":"...\\backend\\data\\models\\sherpa-onnx-zipformer-vi-30M-int8-2026-02-09","missing_files":[],"num_threads":4,"chunk_seconds":28,"loaded":false},"loaded_models":[]}
TRANSCRIBE {"wallMs":920,"provider":"local_whisper","model":"base","device":"cuda","language":"vi","text":"ờ cũng hỗ trợ cho lâu lâu cũng cho dạo cho này chuyện","segments":[{"start":0,"end":3.74,"text":"ờ cũng hỗ trợ cho lâu lâu cũng cho dạo cho này chuyện","speaker":"Speaker 1"}]}
```

→ `LocalWorkerClient.isAvailable()`, `.health()`, `.transcribeChunk()` chạy thật với worker, không cần sửa server. Request từ Node chỉ gồm `{audioPath, language, prompt, vocabularyHint}` đúng như code client; worker tự chọn provider chain và trả đủ `text/segments/language/provider/device/model`.

### 3.3. Kiểm tra model bằng downloader (offline, không tải mới)

```text
> python stt-worker/download_models.py --verify-only --provider all --model base
Zipformer verified: ...\backend\data\models\sherpa-onnx-zipformer-vi-30M-int8-2026-02-09 (32.3 MB, sha256 ok)
faster-whisper verified: C:\Users\Acer\.cache\huggingface\hub\models--Systran--faster-whisper-base\snapshots\... (141.0 MB, 4 files)
model.bin sha256=d01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9
```

### 3.4. Benchmark thực tế

Số đo chi tiết (HTTP thật tới worker, RTX 3050 4GB) đã ghi vào `reports/benchmark-gpu.md` mục “Phase 6C — stt-worker HTTP sidecar”. Tóm tắt:
- Zipformer 3.74s: cold 1.316s (RTF 0.352), warm 0.086s (RTF 0.023), 0 MiB VRAM.
- Whisper `base` GPU (auto fallback từ `small` chưa cache): 3.74s cold 2.459s (RTF 0.6575), warm 0.296s (RTF 0.0793), ~248 MiB VRAM used.
- Audio 30s tiếng Việt (ghép lặp từ wav mẫu): whisper base GPU RTF **0.0115 / 0.0107** (0.344s / 0.321s), Zipformer CPU RTF **0.022** (0.661s) → đạt mục tiêu RTF < 0.2 cho 30s.
- `small` chưa được tải/đo trong phase này (không tự tải model nặng); health báo `model_cached=false` cho `small` và `effective_model=base`.

## 4. Build `stt-worker.exe` (t? ki?m tra l?i tr?c ti?p sau khi d?ng subagent)

- L?n build ??u (subagent): onefile 1.74GB ch?a nh?m tensorflow/jaxlib/torch/cublas/cv2... do build tr??c khi exe b? b? exclude; ?? x?a.
- Build l?i b?ng `stt-worker/build.ps1 -Mode onefile`: **120.3 MB**, nh?ng khi ch?y th?c t? b?o `[PYI-...:ERROR] Could not create temporary directory!` (k? c? khi ??i TEMP/TMP sang th? m?c m?i ghi ???c) ? onefile kh?ng d?ng ???c trong m?i tr??ng hi?n t?i.
- Build b?ng `stt-worker/build.ps1 -Mode onedir`: **OK**, `stt-worker/dist/stt-worker/stt-worker.exe` 19.2 MB, t?ng th? m?c **294.2 MB**.
- Smoke test tr?c ti?p onedir exe (port 18766, `STT_WORKER_PROVIDER_ORDER=local_zipformer`, model Zipformer t? `backend/data/models`):
  - `/health` OK sau ~5.1s kh?i ??ng: `device=cuda`, `compute_type=int8_float16`, `gpu.name=NVIDIA GeForce RTX 3050 Laptop GPU`, `vram_total_mb=4096`, `local_whisper.effective_model=base`, `model_cached=true`, `local_zipformer.model_cached=true`.
  - `/transcribe` v?i `test_wavs/0.wav`: HTTP 200 trong **1.74s** (cold zipformer), `provider=local_zipformer`, `device=cpu`, text/segments tr? ??ng.
- Quy?t ??nh: d?ng **onedir bundle** cho Phase 6D installer (`resources/stt-worker/`); gi? `build.ps1` h? tr? c? two modes, ghi ch? onefile c?n ?i?u tra ri?ng.

## 5. Acceptance Phase 6C

| Hạng mục | Kết quả | Bằng chứng |
|---|---|---|
| `stt-worker/` HTTP sidecar localhost-only: `/health`, `/transcribe`, `/warmup`, `/unload`, graceful shutdown | PASS | `stt-worker/worker.py`, `config.py` (host loopback validate); tests + chạy thật |
| Protocol khớp `localWorkerClient.ts` + `health.ts`/`stt/index.ts` (không sửa server) | PASS | §2 + §3.2 output Node thật |
| faster-whisper GPU-first `int8_float16`, fallback CUDA→CPU (load + OOM), fallback Zipformer | PASS | `providers/faster_whisper_gpu.py`, `providers/__init__.py`; tests fallback (mock) + chạy GPU thật (`device=cuda`, `int8_float16`) |
| Zipformer CPU offline, chunks 28s + timestamps/tokens | PASS | `providers/sherpa_zipformer.py`; test Zipformer thật; benchmark 30s |
| Model manager paths (`LAXIS_DATA_DIR/models`, dev fallback, env override), `model_cached`, không tự tải model | PASS | `model_manager.py`; tests; health output; `STT_WORKER_ALLOW_DOWNLOAD=0` mặc định |
| Downloader verify/checksum/resume/offline | PASS | `download_models.py`; tests resume/checksum; verify-only thật cho Zipformer + base |
| Input validation + lỗi JSON `{error}`, không lộ secret/token | PASS | tests validation 18 case, 401/413/404/405/500/503; health không chứa token |
| Tests `stt-worker/tests/test_worker.py` | PASS | 29 passed + 24 subtests (?? ch?y l?i tr?c ti?p) |
| `stt-worker.exe` standalone + smoke `/health` + `/transcribe` | _PENDING_ | §4 |
| Không commit model weights / build artifacts | PASS | `.gitignore` cập nhật; không commit/push gì |
| Không chạm `backend/`, `server/`, `desktop/`, `frontend_v2/`, `launcher.py`, DB thật, `.env*` | PASS | Chỉ tạo `stt-worker/` + sửa `.gitignore`, `reports/benchmark-gpu.md`, `reports/verification-phase6c.md` |

## 6. Residual / gaps

- `small` model chưa tải/benchmark (mới đo `base` có sẵn); RTF `small` trên RTX 3050 4GB chưa có số thật.
- Chưa test OOM CUDA thật (chỉ test fallback bằng mock load/transcribe raise); chưa test CUDA thật trong môi trường không có GPU.
- Chưa test `STT_WORKER_TOKEN` với Node client (client hiện chưa gửi token; mặc định worker không bật token để tương thích); khi bật token cần cập nhật client/launcher gửi header.
- Node spawn/restart worker + retry record khi crash (lifecycle) thuộc phạm vi Node/desktop (6B/6D) — chưa có trong repo `server/`; Phase 6C chỉ cung cấp sidecar + protocol.
- `-IncludeCuda` (GPU pack nhúng CUDA DLL) chưa build thử (ước tính +~1.8GB); exe mặc định không nhúng CUDA, dùng CUDA nếu DLL có sẵn hoặc `-IncludeCuda`.
- Không sửa `server/` (ngoài phạm vi) nên chưa có code Node spawn worker/self-restart trong phase này.
- Test dùng `unittest` + pytest; warning `.pytest_cache` quyền host không ảnh hưởng.
