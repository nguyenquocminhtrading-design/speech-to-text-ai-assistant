# Xác minh Phase 1 (2026-12-28)

## Phạm vi và an toàn dữ liệu

- Chỉ triển khai Phase 1 của Rev 2. Không sửa `.env`, không in giá trị secret, không gọi Groq/OpenAI thật.
- Test đặt `DATABASE_URL` và `AUDIO_STORAGE_PATH` vào thư mục tạm trước khi import `main` (`backend/tests/conftest.py:9`), đồng thời chặn `load_dotenv()` của module production trong test. Không ghi/xóa `backend/database.db`, audio thật, `database.db` ở root, hoặc record id 15.
- Không chạy recovery trên DB thật. Không commit/push.

## Files đã tạo/sửa

- `backend/main.py:51,189,245,278,304,483`: chuẩn hóa MIME, ffprobe validate/duration, serialize JSON an toàn, recovery startup có chống job trùng (pending/active), và API `retry-transcription`.
- `backend/tests/conftest.py:9`, `backend/tests/__init__.py`, `backend/tests/test_api.py:40`: test API cô lập DB/audio tạm; provider STT/insights đều fake.
- `frontend_v2/src/components/Report.js:163`: sửa `actionItems.map((act, idx)...)`.
- `frontend_v2/src/components/MeetingDetail.js:87,155,306`: sửa biến `question`, polling trạng thái, banner lỗi và retry transcription.
- `frontend_v2/src/app/page.js:47,233,377,600`: MediaRecorder MIME tường minh, record độc lập Web Speech, flush interim, duration theo `Date.now`, draft/error, beforeunload và wake lock.
- `frontend_v2/src/components/VoiceKeyboardView.js:16,75,86`: ngôn ngữ theo browser, flush interim, khóa controls lúc lưu.
- `frontend_v2/src/lib/api.js:14`: render FastAPI 422 array dễ đọc.
- `frontend_v2/src/components/ErrorBoundary.js:5`, `frontend_v2/src/app/layout.js:2`: ErrorBoundary và wrap root.

## Command đã chạy và output thực tế

```text
python -m pytest backend/tests -q
.....                                                                    [100%]
5 passed, 3 warnings in 2.91s
```

Warnings là FastAPI deprecation cho `@app.on_event("startup")` và pytest không ghi được `.pytest_cache`; không có test failure. Fixture sinh WAV hợp lệ bằng ffmpeg; upload/test provider đều fake. TestClient upload hợp lệ đã nằm trong `test_upload_normalizes_webm_and_records_duration`.

```text
python -m py_compile backend/main.py backend/audio_service.py backend/stt_service.py backend/database.py
(exit 0; không có output)
```

Lệnh ESLint bắt buộc chạy qua `cmd /c` vì PowerShell chặn `npx.ps1` theo execution policy:

```text
cd frontend_v2; cmd /c npx eslint src --rule "no-undef:error"
```

Kết quả: không còn lỗi `no-undef` ở `Report.js` hay `MeetingDetail.js`. Lệnh vẫn exit 1 vì cấu hình hiện hành báo 15 lỗi `react-hooks/set-state-in-effect`/`react-hooks/refs` và 2 warnings `exhaustive-deps` ở các component ngoài scope Phase 1 (ví dụ `FloatingDockPlayer`, `FoldersView`, `SharedView`, `TranscriptViewer`, cùng một số lỗi đã có tại `page.js`). Đây không phải `no-undef`; không refactor rộng các component đó trong Phase 1.

## Acceptance

| Hạng mục | Kết quả | Bằng chứng |
|---|---|---|
| MIME `audio/webm;codecs=opus`, `audio/mp3`, bytes invalid | PASS | pytest: upload completed/duration/audio file, mp3 không 415, invalid trả 422 |
| Duration thật ffprobe | PASS | pytest kiểm tra `duration_seconds > 0` từ WAV thật |
| retry transcription 404/422/409/202 logic | PASS một phần | pytest kiểm tra 202 thành completed và 422 thiếu audio; code có 404/409. 404/409 chưa có test riêng |
| Recovery audio/text/empty | PASS | pytest kiểm tra requeue audio, finalize transcript legacy, fail rõ ràng khi thiếu cả hai |
| UI no-undef audit | PASS | hai điểm `idx`/`question` đã sửa; ESLint không báo `no-undef` |
| Full ESLint command exit 0 | FAIL (ngoài scope) | còn 15 lỗi hooks/refs pre-existing như nêu trên |
| Python compile | PASS | exit 0 |

## Chưa test và residual risk

- Chưa test Chrome/Edge/WebView2 với micro thật, MediaRecorder/SpeechRecognition và wake lock; chưa chạy Playwright. Không thực hiện vì Phase 1 này không khởi động browser/micro thật.
- Recovery startup chưa chạy trên DB thật theo yêu cầu an toàn. `@app.on_event` hoạt động nhưng có warning deprecation; có thể chuyển lifespan ở phase sau nếu cần.
- `retry-transcription` 404/409 có nhánh code nhưng chưa có assertion pytest riêng.
- Full ESLint bị chặn bởi 15 cảnh báo-lỗi hooks/refs hiện hữu ngoài hai `no-undef` mục tiêu.

## Lệnh recovery DB thật (chưa chạy)

Sau khi người vận hành đã xác nhận backup Phase 0, khởi động backend bình thường để startup hook tự chạy:

```powershell
Set-Location 'C:\Users\Acer\Desktop\My carrer\speech to text\backend'
python -m uvicorn main:app --host 127.0.0.1 --port 8000
```

Hook chỉ xử lý row `uploaded`/`processing`: có audio thì requeue; chỉ có transcript thì tạo insights; thiếu cả hai thì đánh dấu failed. Không xóa record id 15.

## Audit fix round 1 (2026-12-28)

- Fixed the legacy transcript startup-recovery path in `backend/main.py`. It now schedules the recovery worker with `asyncio.to_thread`, guarded by `PENDING_JOBS`, so the FastAPI startup event never invokes a function using `asyncio.run()` on its active event loop.
- The dedicated legacy worker only generates/persists insights and completion/error state. It never assigns `item.segments`, so existing multi-segment speaker/timing data is preserved. Successful insights clear `error_message`; a failed insights call keeps the transcript and original segments and records `Transcript recovered, but insights generation failed.`
- Added `test_startup_recovers_legacy_transcript_without_overwriting_segments`. It creates a `processing` row with a transcript and two segments in the temporary test database, enters `with TestClient(main.app)` to run startup recovery, polls the background task, and asserts completed status, summary, no error, and exact segment preservation.

Actual verification output:

```text
python -m pytest backend/tests -q
......                                                                   [100%]
6 passed, 3 warnings in 3.90s
```

Warnings are FastAPI's existing `@app.on_event("startup")` deprecation and pytest cache write access; no test failed. The first sandboxed attempt could not launch the existing `ffmpeg` fixture generator (`WinError 5`), so the passing run was executed with the required process permission. Tests used only the temp database/audio paths configured by `backend/tests/conftest.py`.

```text
python -m py_compile backend/main.py
(exit 0; no output)
```

```text
cd frontend_v2; npx eslint src --rule "no-undef:error"
PowerShell blocked npx.ps1 by execution policy; equivalent command run:
cmd /c npx eslint src --rule "no-undef:error"

exit 1: 17 existing frontend lint findings (15 errors, 2 warnings), all
`react-hooks/set-state-in-effect`, `react-hooks/refs`, or
`react-hooks/exhaustive-deps`; ESLint reported no `no-undef` finding.
```
