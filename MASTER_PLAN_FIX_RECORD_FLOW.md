# 🎯 MASTER PLAN — Fix luồng "Finish Record không cập nhật Conversation"

> Ngày kiểm tra: 31/10/2026 · Phạm vi: toàn bộ `backend/` + `frontend_v2/` + môi trường runtime đang chạy thật
> Hiện tượng báo cáo: *Thu voice thì có transcript (live captions) và tưởng là đã lưu, nhưng bấm STOP/finish record thì không có conversation (meeting) nào được tạo/cập nhật.*

---

## 1. KẾT LUẬN NHANH (TL;DR)

**Root cause chính (P0) KHÔNG nằm trong logic code record — mà nằm ở môi trường runtime:**

1. **Backend FastAPI KHÔNG hề đang chạy.** Port `8000` đang bị chiếm bởi một server tĩnh của **dự án khác** (`python -m http.server` — Python 3.13, serving trang *"Dashboard Quỹ Đầu Tư"*), thậm chí có **2 process** listen trên port này cùng lúc (`0.0.0.0:8000` PID 49972 và `127.0.0.1:8000` PID 100964).
2. Frontend gọi `http://localhost:8000` cho **mọi** API (`frontend_v2/src/lib/api.js:1`) → mọi request đều rơi vào server tĩnh kia → **404 Not Found**.
3. Vì transcript live đến từ **Web Speech API của trình duyệt** (chạy hoàn toàn client-side, không cần backend) nên bạn vẫn thấy chữ chạy → tưởng "đã lưu và có transcript". Nhưng khi bấm STOP, `POST /api/web-speech-finalize` gặp 404 → **không có meeting nào được ghi vào DB** → không conversation nào được update. Đúng như triệu chứng.
4. **Lỗi còn bị giấu**: nơi hiển thị `error` của app chỉ nằm trong `MeetingList` và **chỉ khi danh sách rỗng** (`MeetingList.js:42`). Khi list đã có meeting, lỗi finalize **không hiện ở bất kỳ đâu** → người dùng thấy "im lìm" thay vì thấy báo lỗi.

**Bằng chứng DB**: `backend/database.db` chỉ có meeting cuối cùng là **id=10, tạo 2026-10-30 07:08 UTC (source=web_speech)** — tức luồng finalize đã từng hoạt động tốt khi backend còn chạy. Từ đó tới nay **0 meeting mới**. Thư mục `backend/data/audio/` **rỗng hoàn toàn** (0 file) → thực tế không có gì được lưu cả.

---

## 2. BẰNG CHỨNG THU THẬP ĐƯỢC (đã verify trực tiếp)

| # | Kiểm chứng | Kết quả |
|---|------------|---------|
| E1 | `GET http://localhost:8000/health` | **404** (backend FastAPI luôn có `/health`, `/docs`, `/openapi.json` — cả 3 đều 404) |
| E2 | Header trả về từ port 8000 | `Server: SimpleHTTP/0.6 Python/3.13.0` + HTML tiêu đề **"Dashboard Quỹ Đầu Tư"** → server tĩnh của dự án khác |
| E3 | `netstat -ano` | `0.0.0.0:8000` PID 49972 **và** `127.0.0.1:8000` PID 100964 cùng LISTENING |
| E4 | `GET http://localhost:3000` | Đang chạy Next.js của đúng dự án này ("Speech to Text - AI Meeting Assistant") |
| E5 | SQLite `backend/database.db` | 10 meetings, meeting mới nhất id=10 (30/10/2026), **không có meeting nào mới hơn** |
| E6 | `backend/data/audio/` | **0 file** — không hề có bản ghi nào được lưu server-side |
| E7 | `frontend_v2` không có `.env`/`.env.local` | Frontend dùng mặc định `http://localhost:8000` (`api.js:1`) |

---

## 3. LUỒNG GHI ÂM END-TO-END & ĐIỂM GÃY

### 3.1 Luồng hiện tại (theo code)

```
[User bấm REC]
  page.js:167 startWebSpeech()
  ├─ getUserMedia(...)                    → microphone
  ├─ MediaRecorder.start(5000)            → mediaChunksRef (chỉ trong RAM trình duyệt)
  └─ new SpeechRecognition(...)           → transcript live (BROWSER-ONLY, không cần backend) ✅ bạn thấy chữ chạy
[User bấm STOP]
  page.js:271 stopWebSpeech()
  ├─ stopMediaCapture()                   → gộp blob audio trong RAM
  ├─ POST /api/web-speech-finalize  ──────→ ❌ GÃY Ở ĐÂY: http://localhost:8000 là server tĩnh của
  │                                          dự án khác → 404 → apiFetch throw
  ├─ catch → setError(e.message)          → ⚠️ LỖI KHÔNG ĐƯỢC HIỂN THỊ (xem §4.2)
  └─ → không setMeeting, không refresh list → KHÔNG có conversation mới
```

### 3.2 Các file/line liên quan trực tiếp

| File | Line | Vai trò |
|------|------|---------|
| `frontend_v2/src/lib/api.js` | 1 | API base `http://localhost:8000` |
| `frontend_v2/src/app/page.js` | 167–249 | `startWebSpeech` — Web Speech + MediaRecorder |
| `frontend_v2/src/app/page.js` | 271–323 | `stopWebSpeech` — finalize + attach audio + refresh |
| `frontend_v2/src/app/page.js` | 318–319 | `catch (e) { setError(e.message) }` — lỗi bị nuốt |
| `frontend_v2/src/components/MeetingList.js` | 42 | `{error}` chỉ render khi list RỖNG |
| `backend/main.py` | 633–690 | `/api/web-speech-finalize` — chạy insights NGAY TRONG request |
| `backend/main.py` | 26 | CORS chỉ cho `http://localhost:3000` |

---

## 4. TOÀN BỘ VẤN ĐỀ TÌM THẤY (phân loại theo mức độ)

### 🔴 P0 — Môi trường (gây lỗi hiện tại 100%)

**P0-1. Backend không chạy + port 8000 bị dự án khác chiếm.**
- 2 process `python -m http.server` (Dashboard Quỹ Đầu Tư) đang listen 8000.
- Hệ quả: toàn bộ API của app đều 404 → không tạo meeting, không load list, không task, không usage.
- Khả năng cao: sau khi bạn khởi động lại máy, server tĩnh của dự án kia được chạy lại trước, rồi `uvicorn` của bạn bind port thất bại (lỗi `only one usage of each socket address`) — hoặc bạn chưa từng start backend trong phiên làm việc này.

**P0-2. (Hệ quả) Lỗi finalize bị nuốt im lặng.**
- `stopWebSpeech` bắt lỗi xong chỉ `setError()`; nhưng `error` không có chỗ hiển thị toàn cục — `MeetingDetail` không nhận prop `error`, `MeetingList` chỉ hiện khi rỗng, modal đã đóng, LiveCaptions đã tắt.
- Người dùng kết thúc record và thấy... không có gì xảy ra. Đây là lý do bạn "không biết nó lỗi ở đâu".

### 🟠 P1 — Lỗi code làm luồng record thiếu ổn định (sẽ gây lỗi khác dù đã fix port)

**P1-1. `/api/web-speech-finalize` chạy toàn bộ AI trong request (blocking lâu).**
- `main.py:633-690`: diarization + insights (có map-reduce cho transcript dài: mỗi chunk sleep 3s, backoff tới 30s, 2 model × 2 lần thử, timeout 120s) chạy **inline** → request có thể kéo dài vài phút → trình duyệt/proxy ngắt kết nối → FE báo lỗi dù BE vẫn xử lý xong sau đó (meeting "mồ côi" trạng thái, list không tự cập nhật).
- Fix: tạo row `processing` → trả 202 ngay → chạy insights trong `BackgroundTasks` → FE poll (cơ chế poll đã có sẵn: `page.js:130-144`).

**P1-2. `stopMediaCapture()` stop tracks TRƯỚC khi `recorder.stop()`.**
- `page.js:251-269`: `streamRef...track.stop()` chạy trước `recorder.stop()` → chunk cuối dễ bị mất/cụt, file webm có thể thiếu duration. Đúng chuẩn là: `recorder.stop()` → đợi `onstop` → xong mới stop tracks.

**P1-3. Cụm "interim" đang nói dở bị mất khi bấm STOP.**
- `page.js:271-287`: chỉ lấy `finalTranscript.current` (các câu browser đã đánh dấu final); `interimText` hiện hữu trên màn hình bị vứt (`setInterimText('')` trước khi flush). Câu cuối cùng bạn vừa nói thường nằm trong interim → mất khỏi transcript.

**P1-4. Không có cơ chế draft/retry — lỗi 1 lần = mất trắng cả buổi nói.**
- Transcript chỉ tồn tại trong RAM (`finalTranscript.current`). Nếu finalize fail (backend chết, timeout...), không có bản lưu localStorage, không có nút retry → toàn bộ nội dung mất khi refresh.

**P1-5. Frontend không hề kiểm tra backend sống/chết trước và trong khi ghi âm.**
- Không có preflight `/health`, không có banner trạng thái. Người dùng có thể thu 30 phút rồi mới phát hiện backend chết từ đầu.

### 🟡 P2 — Lỗi chất lượng (không chặn luồng, nhưng gây "ổn định" giả tạo)

**P2-1. `created_at` serialize thiếu múi giờ → sai ngày/giờ hiển thị.**
- `main.py:99`: `item.created_at.isoformat()` trên datetime naive-UTC → trả về `"2026-10-30T07:08:51"` (không có `Z`). JS `new Date(...)` hiểu là **giờ local** → ở VN (UTC+7) giờ hiển thị lệch 7 tiếng và nhóm theo ngày (`page.js:369-375`) có thể sai ngày. Fix: trả ISO có `Z` (UTC) để JS tự convert.

**P2-2. CORS chỉ whitelist `http://localhost:3000`.**
- `main.py:25-26`: mở app qua `127.0.0.1:3000` hoặc port khác là toàn bộ request bị chặn CORS. Nên thêm `http://127.0.0.1:3000`.

**P2-3. Attach audio nuốt lỗi im lặng.**
- `page.js:309-311`: `.catch(() => {})` — nếu file > 25MB (`MAX_UPLOAD_BYTES`, `main.py:30`) bị 413 thì bản ghi âm âm thầm không có trên server mà người dùng không hay biết.

**P2-4. Đổi ngôn ngữ trong lúc ghi (LiveCaptions select) không tác động lên recognition đang chạy.**
- `recognition.lang` được set 1 lần lúc start (`page.js:207`); nếu đổi `formLang` giữa chừng thì finalize sẽ gửi `language` khác với ngôn ngữ thực tế của transcript → diarization/insights sai ngữ cảnh. Nên khóa `recordingLangRef` lúc start.

**P2-5. `duration_seconds` lấy từ state `recordingTime` thay vì tính từ `recordingStartTimeRef`** — an toàn hơn khi re-render/lag timer (`page.js:299`).

**P2-6. `VALID_TEMPLATES` khai báo SAU endpoint dùng nó (`main.py:184` dùng, `main.py:220` khai báo)** — chạy được nhờ Python resolve lúc gọi, nhưng là bẫy style; nên chuyển lên đầu file.

**P2-7. Bảo mật: `GROQ_API_KEY` thật đang nằm trong `backend/.env`.** `.gitignore` đã cover (tốt), nhưng key đã từng tồn tại dạng plaintext và đã rò rỉ qua nhiều lần copy → **nên rotate key** tại https://console.groq.com.

**P2-8. Web Speech API chỉ chạy trên Chrome/Edge và cần internet Google** — Firefox/Safari sẽ không có transcript; `recognition.onerror('network')` chỉ setError nhưng record vẫn tiếp tục "im lặng". Nên chặn record khi không hỗ trợ/không có mạng.

---

## 5. KẾ HOẠCH FIX CỤ THỂ

### GIAI ĐOẠN 0 — Cứu môi trường (làm NGAY, không cần sửa code) ⏱ ~5 phút

```powershell
# B1. Tìm process đang chiếm port 8000 (2 PID hiện tại: 49972, 100964 — số có thể đổi sau khi restart máy)
netstat -ano | findstr :8000

# B2. Kill các process đó (CHÚ Ý: đây là server tĩnh của dự án "Dashboard Quỹ Đầu Tư" —
#     xác nhận không ai đang dùng trước khi kill)
taskkill /PID <PID> /F

# B3. Start backend đúng dự án
cd "C:\Users\Acer\Desktop\My carrer\speech to text\backend"
uvicorn main:app --reload --host 0.0.0.0 --port 8000

# B4. Verify
#   GET http://localhost:8000/health  → {"status":"ok","stt_configured":true}
#   GET http://localhost:8000/docs    → Swagger UI mở được
```

Sau đó test trên app: record ~30 giây → STOP → meeting mới phải xuất hiện đầu danh sách với title do AI đặt.

**Phòng tái phát (làm 1 lần):**
- Tạo script `start-dev.ps1` ở root: tự kiểm tra port 8000 còn trống không → cảnh báo/kill → mới start backend → rồi start frontend. Không tự động start server tĩnh nào trên 8000.
- (Tùy chọn, an toàn tuyệt đối) Đổi backend sang port riêng ví dụ `8010`, tạo `frontend_v2/.env.local` với `NEXT_PUBLIC_API_BASE_URL=http://localhost:8010` → hai dự án không bao giờ giành port nữa.

### GIAI ĐOẠN 1 — Fix code P1 (ổn định hóa luồng record) ⏱ ~2–4 giờ

**1a. Backend: finalize trả 202 + chạy insights nền** (`backend/main.py`)

- Tách phần diarize + insights (dòng 654–688) thành hàm `process_web_speech_finalization(item_id, text, segments, language, participants, template)` (mẫu giống `process_transcription` dòng 131–164).
- Endpoint chỉ: validate → INSERT row `status="processing"` → `background_tasks.add_task(...)` → `return serialize(item)` với `status_code=202`.
- FE đã có sẵn `pollMeeting()` → chỉ cần gọi sau khi nhận 202: trong `stopWebSpeech` thay logic hiện tại bằng:
  ```js
  const data = await apiFetch('/api/web-speech-finalize', {...});   // 202, status=processing
  setMeeting(data); setView('detail'); setActiveTab('notes');
  if (audioBlob && data?.id) attachAudio(data.id, audioBlob);       // attach song song
  pollMeeting(data.id);                                             // poll tới 'completed'/'failed'
  ```
- Lợi ích: request trả < 1 giây; không còn timeout; meeting luôn xuất hiện trong list ngay (kể cả khi AI đang chạy, list vẫn hiện card trạng thái processing).

**1b. Frontend: hiện lỗi TOÀN CỤC + draft/retry** (`frontend_v2/src/app/page.js`)

- Thêm banner lỗi toàn cục trong `app-shell` (hiển thị `error` ở mọi view, kèm nút đóng):
  ```jsx
  {error && <div className="global-error">{error}<button onClick={() => setError('')}>×</button></div>}
  ```
- Trước khi POST finalize: `localStorage.setItem('stt_draft', JSON.stringify({text, segments, formLang, participants, template, ts}))`.
- Khi finalize thành công → xóa draft. Khi thất bại → banner hiện **nút "Thử lại lưu meeting"** gọi lại `finalizeFromDraft()` (refactor phần POST ra hàm riêng để tái sử dụng).

**1c. Sửa thứ tự stop MediaRecorder** (`page.js:251-269`)

```js
const stopMediaCapture = () => new Promise((resolve) => {
  const recorder = mediaRecorderRef.current;
  if (!recorder || recorder.state === 'inactive') {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null; mediaRecorderRef.current = null; resolve(null); return;
  }
  recorder.onstop = () => {
    const blob = new Blob(mediaChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
    streamRef.current?.getTracks().forEach((t) => t.stop());   // stop tracks SAU khi recorder xong
    streamRef.current = null; mediaRecorderRef.current = null;
    resolve(blob.size > 0 ? blob : null);
  };
  recorder.stop();                                             // stop recorder TRƯỚC
});
```

**1d. Flush interim khi STOP** (`stopWebSpeech`)

```js
if (interimText.trim()) {                 // câu đang nói dở vẫn đưa vào transcript
  finalTranscript.current += interimText.trim() + ' ';
  liveSegmentsRef.current.push({ start: lastEnd, end: elapsed, text: interimText.trim() });
}
```
(giữ `interimText` trong state/ref riêng để đọc được tại thời điểm stop; set cờ `stopRequestedRef` để `onresult` không ghi đè sau khi stop.)

**1e. Khóa ngôn ngữ + duration lúc ghi** (`startWebSpeech/stopWebSpeech`)

- `recordingLangRef.current = formLang` lúc start; finalize dùng `recordingLangRef.current`.
- `duration_seconds: Math.round((Date.now() - recordingStartTimeRef.current) / 1000)`.

### GIAI ĐOẠN 2 — Fix code P2 (chất lượng & hiển thị) ⏱ ~2–3 giờ

1. **`main.py serialize()`**: trả `created_at`/`updated_at` dạng UTC có `Z`:
   ```python
   (item.created_at.replace(tzinfo=timezone.utc).isoformat() if item.created_at else None)
   ```
2. **CORS**: `FRONTEND_ORIGINS` mặc định thêm `http://127.0.0.1:3000`.
3. **Health indicator**: khi mount app gọi `GET /health`; fail → banner đỏ "Backend không khả dụng — transcript sẽ KHÔNG được lưu" + disable nút REC; kiểm tra lại mỗi 30s.
4. **Attach audio**: bỏ `.catch(() => {})`; lỗi (vd 413 >25MB) → hiện toast "Không đính kèm được bản ghi: ..."; transcript vẫn giữ (không mất dữ liệu chữ).
5. **`main.py`**: chuyển `VALID_TEMPLATES` lên trên các endpoint.
6. **Rotate `GROQ_API_KEY`** (xem P2-7).
7. **(Tuỳ chọn)** Watchdog: `GET /api/transcriptions` trả về row `processing` quá 10 phút → backend tự đánh dấu `failed` kèm `error_message` để UI cho nút retry-insights, tránh meeting "kẹt" vĩnh viễn.

### GIAI ĐOẠN 3 — Kịch bản kiểm thử chấp nhận (chạy lại sau mỗi đợt fix)

| # | Kịch bản | Kỳ vọng |
|---|----------|----------|
| T1 | Record 30s → STOP | Meeting mới xuất hiện đầu list < 5s (trạng thái processing), sau < 60s có title/summary AI |
| T2 | Record → STOP khi backend CHƯA chạy | Banner lỗi hiện rõ + draft giữ trong localStorage; start backend → bấm retry → meeting tạo thành công, không mất chữ |
| T3 | Record 30 phút | File audio attach thành công (hoặc toast lỗi 413 rõ ràng); insights chạy nền qua map-reduce không làm UI treo |
| T4 | Đổi ngôn ngữ ở LiveCaptions giữa chừng → STOP | Language ghi trong meeting đúng với ngôn ngữ recognition lúc start |
| T5 | Mở app qua `127.0.0.1:3000` | Không bị CORS chặn |
| T6 | Kill backend giữa khi đang processing | Row không kẹt "processing" quá 10 phút (watchdog đánh dấu failed + retry được) |
| T7 | Restart máy → chạy `start-dev.ps1` | Script phát hiện port 8000 bận → cảnh báo → backend luôn start được |

---

## 6. THỨ TỰ ƯU TIÊN THỰC THI

```
[NGAY]   Giai đoạn 0: free port 8000 → start backend → verify /health → test T1
[1 ngày] Giai đoạn 1: 1a async finalize + 1b error banner/draft-retry + 1c recorder stop + 1d interim + 1e lang/duration
[2 ngày] Giai đoạn 2: timezone, CORS 127.0.0.1, health indicator, attach-audio error, watchdog, rotate key
[Liên tục] Giai đoạn 3: chạy lại T1–T7 sau mỗi đợt sửa
```

Sau Giai đoạn 0, app sẽ hoạt động lại đúng như meeting id=10 đã từng làm (finalize web_speech thành công). Sau Giai đoạn 1, mọi lỗi môi trường/API sẽ **hiện lên rõ ràng** và **không mất dữ liệu transcript** nữa — đây là điều kiện cốt lõi để "chạy ổn định".
