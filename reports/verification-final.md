# Báo cáo tổng hợp Phase 0–5 (Rev 2) — 2026-12-28

- **Người thực hiện:** DeepSeek V4.1 Flash (OpenCode); Codex CLI đã chạy Phase 1 + fix round 1, sau đó hết quota (usage limit tới 26/01/2027). Phase 2–5 do DeepSeek trực tiếp implement.
- **Phạm vi đã làm:** Phase 0, 1 (Codex + audit/fix), 2, 3, 4, 5.
- **Phase 6 (TSX + Node.js + Electron installer):** **CHƯA TRIỂN KHAI** — đây là migration kiến trúc 15–22 ngày; chưa có thay đổi nào cho Phase 6 trong lượt này.
- **An toàn dữ liệu:** `backend/database.db` thật vẫn nguyên (mtime 25/11/2026, 15 record/22 tasks), `backend/.env` nguyên (13/10/2026); backup Phase 0 tại `backups/phase0-20261228-165500/backend-database.db`.

## Trạng thái theo giai đoạn

| Phase | Trạng thái | Báo cáo |
|---|---|---|
| 0 — Backup & baseline | DONE | `reports/verification-phase0.md` |
| 1 — Core flow fixes | DONE (audit + fix round 1) | `reports/verification-phase1.md` |
| 2 — WS live ghi audio bền + durable worker | DONE (trừ IndexedDB fallback + repair WebM partial) | `reports/verification-phase2.md` |
| 3 — STT chain + GPU faster-whisper + Zipformer CPU | DONE (GPU benchmark thật) | `reports/verification-phase3.md`, `reports/benchmark-gpu.md` |
| 4 — DATA_DIR chuẩn, migrate 15 record, backup, export ZIP | DONE (chưa chạy trên LocalAppData thật) | `reports/verification-phase4.md` |
| 5 — Regression/build/report | DONE (chưa chạy E2E browser/mic thật) | file này |
| 6 — TSX redesign + Node.js backend + Electron NSIS installer | **NOT STARTED** (còn 6A–6D) | proposal trong `SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md` |

## Kiểm tra cuối (thực tế)

```text
python -m pytest backend/tests -q
20 passed, 1 warning in 11.95s

python -m py_compile backend/config.py backend/storage.py backend/main.py backend/database.py backend/stt_providers.py backend/stt_service.py backend/audio_service.py
PYCOMPILE_EXIT=0

cd frontend_v2; npx eslint src --rule "no-undef:error"
no-undef: []
counts: {'react-hooks/set-state-in-effect': 7, 'react-hooks/refs': 8, 'react-hooks/exhaustive-deps': 2}

cd frontend_v2; npm run build
- Lần 1: compiled successfully nhưng exit 1 bởi cảnh báo bảo mật Next.js (SecurityFatalError)
- Lần 2 (retry): ✓ Compiled successfully, ✓ Generating static pages (4/4), BUILD_EXIT=0
- Cảnh báo Next.js: phiên bản hiện tại bị ảnh hưởng bởi lỗ hổng bảo mật đã biết; Next đề xuất chạy `next upgrade --agent=security`. Chưa tự nâng cấp dependency (cần user duyệt riêng).
```

## Ma trận mục tiêu G1–G9 (§5 plan)

| ID | Kết quả | Bằng chứng / ghi chú |
|---|---|---|
| G1 Audio ghi xuống đĩa liên tục khi đang record | PASS (API/WS test) | `test_live_ws_persists_chunks_and_finalizes`: file `AUDIO_DIR/<meeting_id>/recording.webm` + `chunks.jsonl`; chưa test mic/browser thật |
| G2 Stop → tự transcribe → diarize → insights → completed | PASS (backend TestClient, fake providers) | `test_live_ws_*`, `test_api.py`; chưa gọi Groq/LLM thật |
| G3 UI hiển thị đủ, không crash, export docx/zip | PASS (build + lint + export test) | `test_export_record_zip_contains_audio_transcript_report_tasks`; `Report.js` fixed; chưa mở browser render |
| G4 Data 1 nơi + migrate 15 record + backup | PASS (migrate trên bản copy thật) | `test_migrate_legacy_copies_all_15_records_and_is_idempotent`; chưa chạy trên `%LOCALAPPDATA%` thật |
| G5 Groq lỗi → local STT; tất cả lỗi → giữ audio + retry | PASS (provider tests + local thật) | `test_stt_providers.py`; benchmark local; chưa test Groq outage thật |
| G6 Crash/restart recovery, không kẹt processing | PASS (test) | startup recovery + watchdog tests; chưa kill process thật giữa lúc chạy |
| G7 Tests + lint + build + one-click | PASS một phần | 20 pytest, py_compile, eslint no-undef 0, next build pass retry; **chưa chạy launcher/run_app.bat thật và Playwright E2E** |
| G8 GPU local RTX 3050 | PASS | `reports/benchmark-gpu.md`: faster-whisper base CUDA int8_float16 RTF 0.091 warm, ~209MB VRAM; Zipformer CPU RTF 0.016 |
| G9 Phase 6 (TSX + Node + installer `.exe`) | NOT STARTED | Xem proposal Phase 6 trong master plan |

## Residual / việc còn nợ (trung thực)

1. **Phase 6 chưa làm:** frontend vẫn JS (chưa TSX redesign), backend vẫn Python/FastAPI (chưa Node.js), chưa có installer NSIS `.exe`. Cần các session riêng cho 6A–6D (15–22 ngày theo plan).
2. **Chưa test browser/mic/WebView2/Playwright E2E** và chưa chạy recovery/migration trên DB thật (id 15 thật vẫn `processing`; backup còn nguyên).
3. **Phase 2 residual:** IndexedDB fallback lưu blob khi WS lỗi chưa làm; chưa có bước repair/remux WebM đứt do crash; `/api/web-speech-finalize` legacy vẫn dùng BackgroundTasks.
4. **Phase 3 residual:** mới benchmark `base` (GPU) + Zipformer; chưa tải/benchmark `small`/`medium`; `.env.example` chưa cập nhật do host chặn edit `.env*`.
5. **Môi trường đã thay đổi:** đã cài `nvidia-cublas-cu12`, `nvidia-cudnn-cu12`, `nvidia-cuda-nvrtc-cu12` vào system Python; đã tải Zipformer-vi-30M-int8 (32.3MB) vào `backend/data/models/`.
6. **Next.js security advisory:** nên chạy `next upgrade --agent=security` (hoặc nâng cấp có kiểm soát) trước khi đóng gói installer; chưa tự nâng cấp vì cần duyệt dependency.
7. ESLint còn 15 lỗi `react-hooks/refs`/`set-state-in-effect` + 2 warnings pre-existing; không có `no-undef`.
8. README chưa cập nhật mô tả kiến trúc mới (WS live, provider chain, DATA_DIR, export zip).
