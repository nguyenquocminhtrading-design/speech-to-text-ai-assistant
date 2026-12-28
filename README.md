# 🎙️ AI Meeting Intelligence Assistant

> Hệ thống trợ lý cuộc họp thông minh – Ghi âm, Phiên âm đa ngôn ngữ, Phân biệt người nói và Sinh Báo cáo AI tự động.
> Kiến trúc tham chiếu: **Laxis Clone** | Backend: **FastAPI + Groq** | Frontend: **Next.js**

---

## 📋 Mục Lục

1. [Tổng Quan Hệ Thống](#-tổng-quan-hệ-thống)
2. [Sơ Đồ Kiến Trúc](#-sơ-đồ-kiến-trúc-hệ-thống)
3. [Luồng Xử Lý Dữ Liệu (End-to-End)](#-luồng-xử-lý-dữ-liệu-end-to-end)
4. [Đặc Tả Output Đầu Ra – Report Module](#-đặc-tả-output-đầu-ra--report-module)
5. [Đặc Tả API (API Reference)](#-đặc-tả-api-api-reference)
6. [Mô Hình Cơ Sở Dữ Liệu](#-mô-hình-cơ-sở-dữ-liệu)
7. [Cài Đặt &amp; Khởi Chạy](#-cài-đặt--khởi-chạy)
8. [Cấu Hình Biến Môi Trường](#-cấu-hình-biến-môi-trường)
9. [Hướng Dẫn Sử Dụng](#-hướng-dẫn-sử-dụng)

---

## 🌟 Tổng Quan Hệ Thống

**AI Meeting Intelligence Assistant** là một hệ thống toàn diện giúp tự động hóa quy trình ghi chép và phân tích cuộc họp, bao gồm:

| Tính Năng                            | Mô Tả                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------- |
| 🎙️**Thu Âm Thời Gian Thực** | Ghi âm trực tiếp từ microphone với bộ lọc chống ồn/vọng cấp phần cứng          |
| 📁**Upload File Âm Thanh**      | Tải lên`.mp3`, `.wav`, `.webm`, `.ogg`, `.m4a` để phiên âm hàng loạt      |
| 🔊**Groq Whisper STT**           | Phiên âm tốc độ cao với`whisper-large-v3-turbo`, hỗ trợ Tiếng Việt & Tiếng Anh |
| 👥**AI Speaker Diarization**     | Tự động phân biệt người nói dựa trên ngữ cảnh hội thoại bằng LLM             |
| 📝**Vocabulary Injection**       | Nạp tên người & từ khóa vào Whisper để tránh nhận sai chữ                       |
| 🧠**AI Report Generation**       | Tạo Báo cáo AI đa chiều: Tóm tắt, Điểm quan trọng, Quyết định, Action Items    |
| 📋**Meeting Minute Format**      | Sinh Biên bản cuộc họp chuẩn hành chính (facilitator, scribe, agenda, resolutions)   |
| ✅**Task Management**            | Action Items tự động đồng bộ vào bảng Tasks, quản lý trạng thái open/done       |
| 🔄**Quick Rename Speaker**       | Đổi tên người nói hàng loạt trên toàn bộ transcript                              |

---

## 🏗 Sơ Đồ Kiến Trúc Hệ Thống

```mermaid
graph TB
    subgraph "Frontend (Next.js :3000)"
        UI[🖥️ UI App Router]
        WS_CLIENT[WebSocket Client]
        WEBSP[Web Speech API]
    end

    subgraph "Backend (FastAPI :8000)"
        API[REST API Endpoints]
        BG[Background Task Worker]
        WS_SERVER[WebSocket Handler /ws/live]
        STT[stt_service.py]
        DB_LAYER[database.py - SQLAlchemy]
    end

    subgraph "Storage"
        SQLITE[(SQLite DB)]
        AUDIO_FS[📂 data/audio/]
    end

    subgraph "Groq Cloud API"
        WHISPER[whisper-large-v3-turbo]
        LLM1[qwen/qwen3.8-27b]
        LLM2[openai/gpt-oss-20b]
        LLM3[allam-2-7b]
    end

    UI -- "POST /api/transcriptions" --> API
    UI -- "POST /api/web-speech-finalize" --> API
    WS_CLIENT -- "ws://.../ws/live/{id}" --> WS_SERVER
    WEBSP --> WS_CLIENT
    API --> BG --> STT
    WS_SERVER --> STT
    STT -- "Audio Transcription" --> WHISPER
    STT -- "Diarization + Insights" --> LLM1
    LLM1 -- "Fallback" --> LLM2
    LLM2 -- "Fallback" --> LLM3
    BG --> DB_LAYER --> SQLITE
    BG --> AUDIO_FS
    API --> DB_LAYER
```

---

## 🔄 Luồng Xử Lý Dữ Liệu (End-to-End)

### Luồng 1: File Upload (REST API)

```mermaid
sequenceDiagram
    participant User as 👤 User
    participant FE as Frontend
    participant BE as FastAPI /api/transcriptions
    participant BG as Background Worker
    participant Whisper as Groq Whisper API
    participant LLM as Groq LLM Chain
    participant DB as SQLite

    User->>FE: Chọn file + nhập participants/language
    FE->>BE: POST multipart/form-data
    BE->>DB: INSERT status=uploaded → 202
    BE->>BG: add_task(process_transcription)
    BG->>Whisper: transcribe(file, vocabulary_hint, temperature=0.0)
    Whisper-->>BG: {text, segments}
    BG->>LLM: diarize_segments_with_ai(segments, participants)
    LLM-->>BG: segments với speaker labels
    BG->>LLM: generate_insights(text, language)
    LLM-->>BG: {title, summary, key_points, decisions, action_items, topics, sentiment, next_meeting_agenda, meeting_minute}
    BG->>DB: UPDATE completed + toàn bộ insights
    BG->>DB: INSERT tasks từ action_items
    FE->>BE: GET /api/transcriptions/{id}
    BE-->>FE: JSON đầy đủ
```

### Luồng 2: Live Recording (Web Speech API)

```mermaid
sequenceDiagram
    participant User as 👤 User
    participant Browser as Trình duyệt (Web Speech API)
    participant FE as Frontend
    participant BE as /api/web-speech-finalize
    participant LLM as Groq LLM Chain
    participant DB as SQLite

    User->>Browser: Bấm nút REC
    Note over Browser: echoCancellation ✓<br/>noiseSuppression ✓<br/>autoGainControl ✓<br/>sampleRate: 48000
    Browser->>FE: Livestream captions realtime
    User->>FE: Bấm STOP
    FE->>BE: POST {text, segments, language, participants}
    BE->>LLM: diarize_segments_with_ai
    LLM-->>BE: segments có speaker
    BE->>LLM: generate_insights
    LLM-->>BE: Full insights + meeting_minute
    BE->>DB: INSERT cuộc họp + tasks
    BE-->>FE: JSON đầy đủ
```

### Luồng 3: WebSocket Streaming

```mermaid
sequenceDiagram
    participant Client as WebSocket Client
    participant BE as /ws/live/{session_id}
    participant Whisper as Groq Whisper

    Client->>BE: POST /api/live-sessions → session_id
    Client->>BE: WebSocket Connect
    BE-->>Client: {type: "ready"}
    loop Mỗi audio chunk
        Client->>BE: bytes (audio chunk)
        BE->>Whisper: transcribe chunk
        Whisper-->>BE: {text, segments}
        BE-->>Client: {type: "final_transcript"}
    end
    Client->>BE: {type: "stop"}
    BE->>BE: finalize → Diarization + Insights
    BE-->>Client: {type: "completed", meeting_id}
```

---

## 📊 Đặc Tả Output Đầu Ra – Report Module

### A. Cấu Trúc JSON Đầy Đủ (API Response Schema)

```json
{
  "id": 10,
  "title": "Họp Sync Tiến Độ Phát Triển Dự Án STT",
  "filename": "meeting_recording.webm",
  "language": "vi",
  "status": "completed",
  "duration_seconds": 185,
  "created_at": "2026-10-14T08:00:00.000Z",
  "audio_url": "/api/transcriptions/10/audio",
  "transcribed_text": "Toàn bộ văn bản phiên âm đầy đủ...",
  "sentiment": "decision-making",
  "topics": ["Speech to Text", "API Backend", "Frontend Next.js"],
  "summary": "Cuộc họp rà soát tiến độ tích hợp tính năng lọc âm và phân biệt người nói...",
  "key_points": [
    "Bộ lọc âm giảm 80% tạp âm môi trường và tiếng vang.",
    "Groq Whisper xử lý file nhanh gấp 5 lần so với Whisper truyền thống."
  ],
  "decisions": [
    "Thống nhất API schema cho Action Items bao gồm task, owner, due_date và priority.",
    "Phát hành bản thử nghiệm nội bộ vào thứ Sáu tuần này."
  ],
  "action_items": [
    {
      "task": "Hoàn thiện tài liệu README và API schema",
      "owner": "Nam",
      "due_date": "Thứ Tư",
      "priority": "high"
    }
  ],
  "next_meeting_agenda": [
    "Đánh giá kết quả thử nghiệm trên dữ liệu âm thanh thực tế"
  ],
  "meeting_minute": {
    "facilitator": "Anh Nam",
    "scribe": "Chị Linh",
    "attendees": ["Nam", "Linh", "Tuấn"],
    "venue": "Phòng họp A3 / Google Meet",
    "meeting_date": "14/10/2026",
    "agenda": [
      "Rà soát tiến độ tích hợp tính năng lọc âm",
      "Chốt kế hoạch kiểm thử và phát hành"
    ],
    "discussion_notes": [
      {
        "agenda_item": "Rà soát tiến độ tích hợp tính năng lọc âm",
        "notes": "Chị Linh báo cáo bộ lọc âm giảm 80% tạp âm. Anh Nam xác nhận kết quả tốt."
      },
      {
        "agenda_item": "Chốt kế hoạch kiểm thử và phát hành",
        "notes": "Thống nhất kiểm thử từ thứ Tư, phát hành nội bộ thứ Sáu."
      }
    ],
    "resolutions": [
      "Phát hành bản thử nghiệm nội bộ vào thứ Sáu 18/10/2026.",
      "Hoàn thiện tài liệu kỹ thuật README trước thứ Tư 16/10/2026."
    ],
    "closing_remarks": "Cuộc họp kết thúc lúc 10h30. Họp tiếp theo thứ Hai tuần tới."
  },
  "segments": [
    { "start": 0.0, "end": 8.5, "speaker": "Nam", "text": "Chào mọi người..." },
    {
      "start": 9.0,
      "end": 18.2,
      "speaker": "Linh",
      "text": "Dạ em đã hoàn thành..."
    }
  ]
}
```

### B. Ý Nghĩa & Ràng Buộc Từng Trường

| Tên Trường           | Kiểu        | Mô Tả                                       | Ràng Buộc                                                                              |
| ----------------------- | ------------ | --------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `title`               | `String`   | Tiêu đề ngắn phản ánh chủ đề chính  | ≤ 10 từ, có ngữ cảnh cụ thể                                                       |
| `sentiment`           | `Enum`     | Không khí/tone của buổi họp              | `productive` / `brainstorming` / `tense` / `decision-making` / `informational` |
| `topics`              | `String[]` | 2–5 thẻ hashtag phân loại                 | Viết hoa chữ đầu, ngắn gọn                                                         |
| `summary`             | `String`   | Tóm tắt 3–5 câu hoàn chỉnh              | Bối cảnh + Nội dung + Kết luận                                                      |
| `key_points`          | `String[]` | Thông tin quan trọng chia sẻ trong họp    | Sự kiện, số liệu, không trùng decisions                                            |
| `decisions`           | `String[]` | Quyết định đã được thống nhất       | Chỉ ghi thỏa thuận thực sự                                                          |
| `action_items`        | `Object[]` | Đầu việc cần làm sau họp                | `task`, `owner`, `due_date`, `priority`                                          |
| `next_meeting_agenda` | `String[]` | Chương trình họp kế tiếp                | Đề xuất từ nội dung cuộc họp                                                      |
| `segments`            | `Object[]` | Câu thoại với timestamp & speaker          | `start`, `end`, `text`, `speaker`                                                |
| `meeting_minute`      | `Object`   | **Biên bản họp chuẩn hành chính** | Xem chi tiết bên dưới                                                                |

### C. Chi Tiết Cấu Trúc `meeting_minute`

| Tên Trường        | Kiểu           | Mô Tả                                       |
| -------------------- | --------------- | --------------------------------------------- |
| `facilitator`      | `String\|null` | Người chủ trì/điều phối cuộc họp     |
| `scribe`           | `String\|null` | Thư ký / người ghi biên bản             |
| `attendees`        | `String[]`    | Danh sách thành phần tham dự              |
| `venue`            | `String\|null` | Địa điểm họp (phòng, nền tảng online) |
| `meeting_date`     | `String\|null` | Ngày giờ tổ chức cuộc họp               |
| `agenda`           | `String[]`    | Danh sách mục chương trình               |
| `discussion_notes` | `Object[]`    | Nội dung thảo luận theo từng mục agenda  |
| `resolutions`      | `String[]`    | Nghị quyết / kết luận chính thức        |
| `closing_remarks`  | `String\|null` | Lời kết / thông báo kết thúc cuộc họp |

---

## 🔌 Đặc Tả API (API Reference)

### Transcriptions

| Method     | Endpoint                                    | Mô Tả                                                              |
| ---------- | ------------------------------------------- | -------------------------------------------------------------------- |
| `POST`   | `/api/transcriptions`                     | Upload file audio → phiên âm bất đồng bộ (202)                |
| `GET`    | `/api/transcriptions`                     | Danh sách (search, status, language, folder, shared, limit, offset) |
| `GET`    | `/api/transcriptions/{id}`                | Chi tiết 1 cuộc họp                                               |
| `GET`    | `/api/transcriptions/{id}/audio`          | Stream file âm thanh gốc                                           |
| `POST`   | `/api/transcriptions/{id}/audio`          | Gắn file audio (MediaRecorder) vào cuộc họp đã tạo            |
| `PATCH`  | `/api/transcriptions/{id}`                | Cập nhật title, action_items, folder, is_shared                    |
| `DELETE` | `/api/transcriptions/{id}`                | Xóa cuộc họp + audio + tasks liên quan                           |
| `PATCH`  | `/api/transcriptions/{id}/rename-speaker` | Đổi tên người nói hàng loạt                                  |
| `POST`   | `/api/transcriptions/{id}/retry-insights` | Chạy lại phân tích AI khi insights lỗi                          |
| `POST`   | `/api/transcriptions/{id}/ask`            | Hỏi đáp AI dựa trên transcript cuộc họp                       |
| `GET`    | `/api/transcriptions/{id}/minute.docx`    | Xuất Biên bản họp .docx theo mẫu chuẩn                         |

**POST /api/transcriptions – Form Fields:**

| Field                | Type                 | Required                  | Mô Tả                                                       |
| -------------------- | -------------------- | ------------------------- | ------------------------------------------------------------- |
| `file`             | `File`             | ✅                        | File âm thanh (webm/mp3/wav/ogg/m4a, ≤ 25MB)                |
| `language`         | `"auto"\|"vi"\|"en"` | ❌ (mặc định `auto`) | Ngôn ngữ cuộc họp hoặc tự nhận diện                   |
| `title`            | `String`           | ❌                        | Tiêu đề tạm (AI sẽ ghi đè)                             |
| `duration_seconds` | `Integer`          | ❌                        | Thời lượng ước tính                                     |
| `participants`     | `String`           | ❌                        | Tên người tham gia, phân cách bằng dấu phẩy           |
| `folder`           | `String`           | ❌                        | Thư mục phân loại                                         |
| `template`         | `String`           | ❌                        | Mẫu AI: `standard` / `minutes` / `actions` / `brief` |

**PATCH rename-speaker – Body:**

```json
{ "old_speaker": "Speaker 1", "new_speaker": "Nguyễn Nam" }
```

### Web Speech Finalize

| Method   | Endpoint                     | Mô Tả                                              |
| -------- | ---------------------------- | ---------------------------------------------------- |
| `POST` | `/api/web-speech-finalize` | Transcript live → Diarization + Insights đồng bộ |

**Body:**

```json
{
  "text": "Toàn bộ nội dung...",
  "segments": [{ "start": 0, "end": 5, "text": "..." }],
  "language": "auto",
  "duration_seconds": 180,
  "title": "Họp Sync",
  "participants": "Nam, Linh, Tuấn"
}
```

### Tasks

| Method     | Endpoint            | Mô Tả                                                     |
| ---------- | ------------------- | ----------------------------------------------------------- |
| `GET`    | `/api/tasks`      | Danh sách tasks (status=open/done/all, search, meeting_id) |
| `POST`   | `/api/tasks`      | Tạo task thủ công                                        |
| `PATCH`  | `/api/tasks/{id}` | Cập nhật status, owner, due_date                          |
| `DELETE` | `/api/tasks/{id}` | Xóa task                                                   |

### Sidebar & Quản trị

| Method  | Endpoint         | Mô Tả                                                  |
| ------- | ---------------- | -------------------------------------------------------- |
| `GET` | `/api/folders` | Danh sách thư mục + số cuộc họp mỗi thư mục     |
| `GET` | `/api/usage`   | Số phút đã dùng trong tháng (gói Basic 300 phút) |

### Live Session & WebSocket

| Method   | Endpoint                  | Mô Tả                                         |
| -------- | ------------------------- | ----------------------------------------------- |
| `POST` | `/api/live-sessions`    | Tạo phiên streaming → trả về`session_id` |
| `WS`   | `/ws/live/{session_id}` | WebSocket stream audio chunks                   |

### Health Check

| Method  | Endpoint    | Mô Tả                                          |
| ------- | ----------- | ------------------------------------------------ |
| `GET` | `/health` | Kiểm tra trạng thái server và cấu hình API |

---

## 🗃 Mô Hình Cơ Sở Dữ Liệu

### Bảng `transcriptions`

| Cột                    | Kiểu             | Mô Tả                                                    |
| ----------------------- | ----------------- | ---------------------------------------------------------- |
| `id`                  | `INTEGER PK`    | ID tự tăng                                               |
| `filename`            | `VARCHAR(255)`  | Tên file gốc                                             |
| `language`            | `VARCHAR(2)`    | `vi` hoặc `en`                                        |
| `title`               | `VARCHAR(500)`  | Tiêu đề AI sinh ra                                      |
| `original_audio_path` | `VARCHAR(1024)` | Đường dẫn file âm thanh lưu cục bộ                 |
| `transcribed_text`    | `TEXT`          | Toàn bộ văn bản phiên âm                             |
| `summary`             | `TEXT`          | Tóm tắt AI                                               |
| `key_points`          | `TEXT`          | JSON Array: điểm quan trọng                             |
| `decisions`           | `TEXT`          | JSON Array: quyết định                                  |
| `action_items`        | `TEXT`          | JSON Array: đầu việc                                    |
| `topics`              | `TEXT`          | JSON Array: thẻ phân loại                               |
| `sentiment`           | `VARCHAR(50)`   | Cảm xúc cuộc họp                                       |
| `next_meeting_agenda` | `TEXT`          | JSON Array: chương trình họp kế                       |
| `meeting_minute`      | `TEXT`          | JSON Object:**biên bản họp chuẩn hành chính**  |
| `segments`            | `TEXT`          | JSON Array: câu thoại + timestamp + speaker              |
| `status`              | `VARCHAR(32)`   | `uploaded` / `processing` / `completed` / `failed` |
| `duration_seconds`    | `INTEGER`       | Thời lượng (giây)                                      |
| `error_message`       | `TEXT`          | Thông báo lỗi nếu thất bại                           |
| `created_at`          | `DATETIME`      | Thời gian tạo (UTC)                                      |
| `updated_at`          | `DATETIME`      | Thời gian cập nhật gần nhất (UTC)                     |

### Bảng `tasks`

| Cột             | Kiểu            | Mô Tả                               |
| ---------------- | ---------------- | ------------------------------------- |
| `id`           | `INTEGER PK`   | ID tự tăng                          |
| `meeting_id`   | `INTEGER FK`   | Liên kết đến`transcriptions.id` |
| `task`         | `TEXT`         | Nội dung công việc                 |
| `owner`        | `VARCHAR(255)` | Người phụ trách                   |
| `due_date`     | `VARCHAR(64)`  | Thời hạn hoàn thành               |
| `status`       | `VARCHAR(16)`  | `open` hoặc `done`               |
| `created_at`   | `DATETIME`     | Thời gian tạo                       |
| `completed_at` | `DATETIME`     | Thời gian hoàn thành               |

> **Dev Migration tự động**: Khi khởi động, hệ thống tự kiểm tra và thêm các cột còn thiếu vào SQLite (`PRAGMA table_info` + `ALTER TABLE`). Không cần chạy migration thủ công. Khi chuyển sang PostgreSQL, dùng **Alembic**.

---

## 🚀 Cài Đặt & Khởi Chạy

### Yêu Cầu

- Python >= 3.11
- Node.js >= 18.x
- Tài khoản Groq: https://console.groq.com

### Backend

```powershell
cd "C:\Users\Acer\Desktop\My carrer\speech to text\backend"
pip install -r requirements.txt
# Tạo file .env (xem phần cấu hình bên dưới)
python -m uvicorn main:app --reload --host 0.0.0.0 --port 8000
```

API Docs: http://localhost:8000/docs

### Frontend

```powershell
cd "C:\Users\Acer\Desktop\My carrer\speech to text\frontend_v2"
npm install
npm run dev
```

Truy cập: http://localhost:3000

### Desktop app Windows

Chạy `run_app.bat` để mở giao diện trong cửa sổ desktop. Chế độ này dùng Python 3.11+, Node.js 20+ và Microsoft Edge WebView2 Runtime; cài dependencies trước:

```powershell
python -m pip install -r backend/requirements.txt -r requirements-launcher.txt
cd frontend_v2
npm ci
```

Để tạo bản đóng gói một file, chạy `.\build_exe.ps1` trong PowerShell. Script dựng Next.js standalone, đóng gói API, Node.js và FFmpeg/FFprobe vào `Laxis.exe`. Đặt file `.env` cạnh EXE với `GROQ_API_KEY=...` trước khi mở. Cơ sở dữ liệu, audio và log được lưu trong `%LOCALAPPDATA%\LaxisAssistant`; secrets không được nhúng vào EXE.

---

## ⚙️ Cấu Hình Biến Môi Trường

Tạo file `backend/.env`:

```env
# === REQUIRED ===
GROQ_API_KEY=gsk_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
GROQ_BASE_URL=https://api.groq.com/openai/v1

# === STT Model ===
OPENAI_TRANSCRIPTION_MODEL=whisper-large-v3-turbo

# === Insights Model (tuỳ chọn, mặc định dùng fallback chain) ===
# OPENAI_INSIGHTS_MODEL=qwen/qwen3.8-27b

# === Custom Prompt (tuỳ chọn) ===
# OPENAI_TRANSCRIPTION_PROMPT_VI=Đây là transcript cuộc họp tiếng Việt...
# OPENAI_TRANSCRIPTION_PROMPT_EN=This is a business meeting recording...

# === Server & Storage ===
FRONTEND_ORIGINS=http://localhost:3000
AUDIO_STORAGE_PATH=./data/audio
MAX_UPLOAD_BYTES=262144000
DATABASE_URL=sqlite:///./database.db
LOG_LEVEL=INFO
OPENAI_TIMEOUT_SECONDS=120
```

**Giới hạn quan trọng:**

- Groq Whisper: giới hạn **25 MB mỗi request** (file lớn hơn cần Audio Chunking)
- Fallback chain: `qwen/qwen3.8-27b` → `openai/gpt-oss-20b` → `allam-2-7b` (tự động khi model bị overload 429/503)

---

## 🎯 Hướng Dẫn Sử Dụng

### Giao Diện Chính

| Khu Vực                     | Mô Tả                                                                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| **Sidebar trái**      | Meetings, Tasks, Folders, Shared, AI Templates, Voice Keyboard — tất cả đều hoạt động thật |
| **Tab Notes**          | Canvas báo cáo: Overview, Action Items, Topics                                                    |
| **Transcript dock**    | Bật Transcript để xem nội dung đầy đủ, speaker badges và tìm kiếm                        |
| **Tab Mind map**       | Sơ đồ chủ đề, hành động và quyết định                                                  |
| **Tab Meeting Minute** | Biên bản họp chuẩn hành chính; xuất .TXT hoặc .DOCX theo mẫu                               |
| **Tab Tasks**          | Công việc đồng bộ với bảng Tasks (tick để lưu DB)                                         |
| **Ask AI**             | Hỏi đáp trên transcript cuộc họp                                                              |
| **Audio Player**       | Floating dock: phát audio, tốc độ, ghi âm, transcript và Ask AI                               |

### Quy Trình Nhanh

1. **Chọn mẫu AI**: Sidebar → `AI Templates` (Chuẩn / Biên bản đầy đủ / Đầu việc / Tóm tắt nhanh)
2. **Nhập thành viên**: Điền tên vào ô `Participants` (phân cách bằng dấu phẩy)
3. **Thu âm / Upload**: Bấm `New Note` → ghi âm hoặc upload. Whisper tự nhận diện ngôn ngữ từ audio; bản xem trước live dùng ngôn ngữ trình duyệt.
4. **Chờ xử lý**: ~10–30 giây (phiên âm → diarization → report)
5. **Xem kết quả**: Chuyển tab Notes / Report / Meeting Minute / Tasks
6. **Quản lý**: Đổi tên tiêu đề (click title), đặt Thư mục, Chia sẻ, Xóa — ngay trên trang chi tiết
7. **Hỏi AI**: Ô `Ask AI` ở dưới màn chi tiết — trả lời dựa trên transcript
8. **Xuất biên bản**: Tab Meeting Minute → `Xuất .DOCX`

### Cấu Trúc Thư Mục

```
speech to text/
├── backend/
│   ├── main.py              # FastAPI app – API endpoints & WebSocket
│   ├── database.py          # SQLAlchemy models & auto-migration
│   ├── stt_service.py       # Groq Whisper + Diarization + Insights (map-reduce cho transcript dài)
│   ├── report_docx.py       # Sinh Biên bản .docx theo mẫu chuẩn
│   ├── requirements.txt
│   ├── .env
│   └── data/audio/          # File âm thanh (auto-created)
├── frontend_v2/
│   ├── src/app/
│   │   ├── layout.js        # Root layout (next/font, lang=vi)
│   │   ├── page.js          # Orchestrator (state + điều hướng view)
│   │   └── globals.css      # Import design system theo thứ tự tầng
│   ├── src/components/      # Sidebar, MeetingList, MeetingDetail, TranscriptViewer,
│   │                        # Report, MeetingMinute, TaskView, LiveCaptions, ...
│   ├── src/lib/             # api.js (fetch wrapper), i18n.js (VI/EN)
│   └── src/styles/          # tokens, base, layout, detail, transcript, report,
│                            # minute, tasks, captions, modal, views
└── README.md
```

### Tech Stack

| Layer                     | Technology                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| **Frontend**        | Next.js 16 (App Router), React 19, Vanilla CSS (design tokens)                            |
| **Backend**         | Python 3.11+, FastAPI, SQLAlchemy, Uvicorn                                                |
| **Database**        | SQLite (dev) → PostgreSQL (prod with Alembic)                                            |
| **STT Engine**      | Groq`whisper-large-v3-turbo`                                                            |
| **AI Insights**     | Groq LLM:`qwen/qwen3.8-27b` → `openai/gpt-oss-20b`                                   |
| **Audio Filtering** | Browser MediaStream API (`echoCancellation`, `noiseSuppression`, `autoGainControl`) |

npo
