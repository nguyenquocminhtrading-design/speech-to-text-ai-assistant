# Xác minh Phase 2 — Ghi âm bền vững (WebSocket + durable worker) — 2026-12-28

- **Người thực hiện:** DeepSeek V4.1 Flash (OpenCode) — thay Codex do Codex CLI hết quota
- **Phạm vi:** Phase 2 Rev 2 (`SPEECH_TO_TEXT_AUDIT_AND_CODEX_PLAN.md`)
- **An toàn dữ liệu:** Không chạm `backend/database.db`, audio thật, `.env`, record id 15 thật; test dùng DB/audio tạm như Phase 1. Backup Phase 0 vẫn còn tại `backups/phase0-20261228-165500/`.

## Files đã sửa/tạo

- `backend/database.py`
  - Thêm cột `Transcription`: `pipeline_stage`, `job_state`, `job_attempts`, `job_error`, `participants`, `last_heartbeat` (+ migration ALTER TABLE).
  - Thêm bảng `LiveSession` (`live_sessions`) lưu session ghi âm bền trong DB.
- `backend/main.py`
  - Thay `@app.on_event("startup")` bằng `lifespan`: start/stop durable worker + `recover_incomplete_transcriptions()`.
  - Thêm worker DB-based: `start_worker/stop_worker/_worker_loop/_claim_next_job/wake_worker`; claim atomic row `job_state='queued'`, heartbeat, watchdog stale `job_state='running'` (retry tối đa `MAX_JOB_ATTEMPTS`, sau đó failed).
  - `process_transcription`: cập nhật `pipeline_stage` (`transcribing → diarizing → analyzing → completed/failed`), lưu transcript/segments trước khi diarize/insights, `job_state` (`running → done/failed`), heartbeat; lỗi rollback + failed rõ ràng.
  - Upload `/api/transcriptions`: tạo row `job_state='queued'`, lưu `participants`, `wake_worker()` — bỏ `BackgroundTasks` cho pipeline dài.
  - `retry-transcription`: reset job về `queued`, `wake_worker()`.
  - `recover_incomplete_transcriptions`: xử lý `recording` (có audio → queue; không audio → failed), `uploaded/processing/queued` (có audio → queue; chỉ có text → legacy recovery giữ nguyên segments; không có gì → failed).
  - Viết lại live session: `create_live_session` lưu `LiveSession` DB + row `status='recording'`; WebSocket `/ws/live/{session_id}` append chunk vào `AUDIO_DIR/<meeting_id>/recording.webm` + `chunks.jsonl`, cập nhật `last_sequence/total_bytes/audio_path` vào DB, xử lý duplicate sequence + sequence gap, ack từng chunk; `stop` hoặc `WebSocketDisconnect` đều đưa job vào worker (không transcribe trực tiếp trong WS); bỏ hoàn toàn `_transcribe_full_recording` ghép `header_bytes` + cắt byte WebM, `_transcribe_trailing_window`, `_finalize_from_audio`, `_abandon_live_session`, `_prune_expired_sessions`.
  - `serialize` trả thêm `pipeline_stage`, `job_state`.
- `backend/tests/conftest.py`: set `WORKER_POLL_SECONDS=0.1` cho test nhanh.
- `backend/tests/test_api.py`: thêm helper poll `wait_for_meeting`, cập nhật upload/retry test chờ worker xử lý, thêm test 404 retry.
- `backend/tests/test_live_ws.py` (mới):
  - `test_live_ws_persists_chunks_and_finalizes`: ready → chunk seq 0 → ack → duplicate seq → status duplicate → chunk seq 1 → stop → finalizing → worker → completed; file audio = `part-0part-1`; manifest 2 dòng; `live_sessions.last_sequence=1`.
  - `test_live_ws_disconnect_queues_finalize`: disconnect không stop → server queue finalize từ audio đã lưu → completed.
  - `test_startup_recovers_interrupted_recording_and_empty_recording`: row `recording` có audio → completed; row `recording` không audio → failed message rõ.
  - `test_watchdog_requeues_stale_running_job`: row `running` stale → watchdog requeue → worker chạy lại → completed, `job_attempts >= 2`.
- `frontend_v2/src/lib/api.js`: thêm `wsUrl(path)` (http→ws).
- `frontend_v2/src/app/page.js`:
  - Thêm refs WS (`liveSessionRef`, `wsRef`, `wsReadyRef`, `pendingChunksRef`, `flushingRef`, `chunkSeqRef`, `stopWaitRef`).
  - `flushPendingChunks`: gửi tuần tự `{"type":"audio","sequence":n}` + binary ArrayBuffer qua WebSocket.
  - `startWebSpeech`: giữ getUserMedia + MediaRecorder (mime tường minh), tạo live session `POST /api/live-sessions`, mở WebSocket `/ws/live/{session_id}`, MediaRecorder `start(2000)`, chunk → queue gửi WS; giữ Web Speech optional như Phase 1.
  - `stopWebSpeech`: flush chunk cuối, gửi `{"type":"stop"}`, chờ `finalizing` (timeout 1.5s), GET meeting theo `meeting_id`, poll tới completed/failed; nếu WS không sẵn sàng/lỗi → fallback REST `submitAudio` như Phase 1 (giữ draft + full blob).
  - Poll status mở rộng gồm `queued`, `recording`.
- `frontend_v2/src/components/MeetingDetail.js`: poll/trạng thái processing gồm `uploaded/processing/queued/recording`; hiển thị thêm `pipeline_stage` trong banner.

## Command đã chạy và output thực tế

```text
python -m pytest backend/tests -q
..........                                                               [100%]
10 passed, 1 warning in 2.87s
```

```text
python -m py_compile backend/main.py backend/database.py
PYCOMPILE_EXIT=0
```

```text
cd frontend_v2; npx eslint src --rule "no-undef:error"
no-undef: []
counts: {'react-hooks/set-state-in-effect': 7, 'react-hooks/refs': 8, 'react-hooks/exhaustive-deps': 2}
```

Ghi chú: 15 lỗi hooks/refs + 2 warnings là pre-existing từ Phase 1/perf; không có `no-undef`.

## Acceptance Phase 2

| Hạng mục | Kết quả | Bằng chứng |
|---|---|---|
| Chunk ghi xuống đĩa ngay khi đang record + manifest + DB session | PASS | `test_live_ws_persists_chunks_and_finalizes`; file `AUDIO_DIR/<meeting_id>/recording.webm` + `chunks.jsonl` |
| Duplicate sequence bỏ qua, ack từng chunk | PASS | test gửi seq 0 lần 2 → `duplicate_chunk` |
| Stop → worker nền → completed, không transcribe trong WS handler | PASS | test stop → finalizing → completed; `BackgroundTasks` đã bỏ khỏi upload/live |
| Disconnect giữa chừng → không mất audio đã ghi, tự finalize | PASS | `test_live_ws_disconnect_queues_finalize` |
| Startup recovery: recording có audio / không audio; legacy text giữ segments | PASS | `test_startup_recovers_interrupted_recording...`, test Phase 1 vẫn pass |
| Watchdog row `running` stale → requeue/failed, không kẹt processing | PASS | `test_watchdog_requeues_stale_running_job` |
| Upload/retry dùng worker bền, Phase 1 tests giữ nguyên | PASS | 10 passed (gồm 6 test Phase 1) |
| Frontend WS live flow + REST fallback + poll statuses | PASS (code + lint) | `page.js`, `MeetingDetail.js`, `api.js`; eslint `no-undef: []` |
| Browser/mic thật E2E | CHƯA TEST | Không mở browser/micro thật trong lượt này (theo giới hạn môi trường); cần test thủ công/Playwright ở Phase 5 |
| Fallback IndexedDB lưu blob khi WS lỗi | CHƯA LÀM (residual) | Hiện fallback REST dùng blob trong RAM + localStorage draft; nếu tab crash trước khi stop và WS lỗi thì còn mất audio (Phase 2 plan mục IndexedDB chưa triển khai) |

## Residual risk / việc còn nợ

- **IndexedDB fallback** cho blob khi WebSocket không khả dụng chưa triển khai; hiện có RAM + localStorage draft + REST fallback lúc stop.
- **WebM đứt do crash**: finalize gọi `transcribe_audio_file` trên file partial WebM; nếu ffmpeg không đọc được phần dư thì record failed nhưng vẫn giữ file để retry (chưa thêm bước repair/remux).
- **Worker chưa chạy trên DB thật**: schema migration (`ALTER TABLE` thêm cột + bảng `live_sessions`) sẽ tự chạy khi backend thật khởi động; chưa chạy lên `backend/database.db` để tránh chạm DB thật trong bước này.
- `/api/web-speech-finalize` (legacy keyboard/Web Speech text-only) vẫn dùng `BackgroundTasks`; chưa chuyển sang worker bền trong Phase 2.
- Chưa test Playwright/trình duyệt/WebView2/mic thật; chưa test WebSocket qua Next.js dev server thật.
- Lỗi hooks/refs ESLint pre-existing vẫn còn 15 lỗi (không thuộc Phase 2).
