# 🚀 MASTER PLAN: ĐÓNG GÓI DESKTOP APP (.EXE), REDESIGN CHUẨN LAXIS, TỰ ĐỘNG NHẬN DIỆN NGÔN NGỮ & BẢO VỆ TOKEN GROQ

> **Mục tiêu:** 
> 1. Đóng gói hệ thống thành **1 file thực thi .exe duy nhất** khởi động 1-click (tự động chạy ngầm Backend FastAPI & Frontend Next.js, mở cửa sổ Desktop App native, tự đóng tiến trình khi thoát, không cần mở terminal).
> 2. **Redesign toàn diện giao diện** bám sát $100\%$ mẫu ảnh Laxis do người dùng cung cấp (sidebar chuẩn Laxis, thanh tabs Notes/Tasks/Mind map, văn bản phân mục Overview/Action Items/Topics, và thanh điều khiển nổi Floating Dock Player ở đáy màn hình).
> 3. **Tự động nhận diện ngôn ngữ (Auto Language Detection):** Loại bỏ hoàn toàn việc phải chọn thủ công tiếng Anh hay tiếng Việt; hệ thống tự động nhận diện ngôn ngữ từ giọng nói và sinh báo cáo theo đúng ngôn ngữ đó.
> 4. **Bảo vệ Token Groq toàn diện (Fallback & Zero-Token Caching):** Tự động chuyển model khi chạm ngưỡng 429, lưu trữ vĩnh viễn vào SQLite để xem lại/chuyển tab/xuất Word tốn đúng **0 token**.

---

## 📸 Phân Tích Giao Diện Mẫu (Laxis Reference Breakdown)

Đối chiếu từ ảnh chụp thực tế người dùng cung cấp:
`C:/Users/Acer/.gemini/antigravity/brain/53940d38-837c-4a46-b6a3-10fa46d86789/.user_uploaded/media_1795580701352_db6e52eb.jpg`

```mermaid
graph TD
    subgraph "Bố Cục Giao Diện Chuẩn Laxis"
        A[Left Sidebar 260px] --> A1[Logo Laxis + Toggle Icon]
        A --> A2[Menu: Meetings / Tasks / Shared / Folders / Templates / Knowledge / Voice Keyboard]
        A --> A3[Quota Widget: Basic Plan 25/300 min + Earn Premium + Upgrade]
        A --> A4[User Profile: Avatar 1 + Tên & Email + Dropdown]
        
        B[Main Workspace] --> B1[Header: Back < + Title lớn + Date/Time + Share & More]
        B --> B2[Sub-Tabs: Notes | Tasks 2 | Mind map]
        B --> B3[Formatting Toolbar: B, I, Lists, Align, Polished v]
        B --> B4[Document Canvas: ✨ Overview | ✅ Action Items | 💡 Topics]
        
        C[Floating Bottom Dock Player] --> C1[Audio Scrubber: Play, 00:00/31:01, 1x, Record]
        C --> C2[Transcript Drawer Button: ≡ Transcript ^]
        C --> C3[Interactive AI Pill: ✨ Ask about this meeting... / templates]
        C --> C4[Action Icons: Popout, Shortcuts]
    end
```

---

## 1. GIAI ĐOẠN 1: ĐÓNG GÓI THÀNH DESKTOP APP KHỞI ĐỘNG BẰNG .EXE (1-Click Launch)

### Vấn Đề Hiện Tại
- Người dùng phải mở 2 cửa sổ terminal riêng biệt: một bên chạy `uvicorn main:app`, một bên chạy `npm run dev`.
- Bất tiện, dễ quên cổng, tốn thao tác và cửa sổ terminal đen gây rối mắt.

### Giải Pháp Kiến Trúc: Windows Standalone Desktop App
Xây dựng giải pháp đóng gói khởi động 1-click:

```mermaid
sequenceDiagram
    participant User as 👤 Người Dùng
    participant Exe as ⚡ LaxisAssistant.exe
    participant Backend as 🐍 FastAPI Backend (:8000)
    participant Frontend as ⚛️ Next.js Server (:3000)
    participant Window as 🖥️ Native App Window (Edge WebView2)

    User->>Exe: Double-click LaxisAssistant.exe
    Exe->>Backend: Khởi động tiến trình ngầm (ẩn hoàn toàn terminal)
    Exe->>Frontend: Khởi động frontend server ngầm
    Exe->>Exe: Kiểm tra Healthcheck http://localhost:8000/health & :3000
    Exe->>Window: Mở cửa sổ Desktop Window (Native App Mode)
    Window-->>User: Giao diện Laxis sẵn sàng tương tác mượt mà
    User->>Window: Đóng cửa sổ app
    Window->>Exe: OnClose Event
    Exe->>Backend: Tự động dọn dẹp và dừng sạch các tiến trình ngầm
```

#### Chi Tiết Triển Khai:
1. **Module Quản Lý Khởi Động (`launcher.py` & Binary EXE):**
   - Viết module Python bằng thư viện `webview` (sử dụng Microsoft Edge WebView2 có sẵn trên $100\%$ máy Windows 10/11):
     - Tạo cửa sổ app desktop chuyên dụng: icon Laxis, tiêu đề "Laxis - AI Meeting Intelligence", kích thước mặc định $1366 \times 850$.
     - Tự động spawn tiến trình `uvicorn` (FastAPI) và `npm start` (Next.js) ở chế độ ẩn (`creationflags=subprocess.CREATE_NO_WINDOW`).
     - Tự động bắt sự kiện `window.close` để kill sạch các process con, không bao giờ để lại tiến trình rác chạy ngầm.
2. **Biên Dịch Ra File Thực Thi `Laxis.exe`:**
   - Dùng `PyInstaller` compile launcher thành 1 file **`Laxis.exe`** duy nhất đặt ngay tại thư mục gốc của dự án.
   - Kèm theo file script chạy nhanh dự phòng `run_app.bat`.

---

## 2. GIAI ĐOẠN 2: REDESIGN TOÀN DIỆN GIAO DIỆN CHUẨN LAXIS (Clean & Modern UI)

Ứng dụng tiêu chuẩn từ **`taste-skill` (anti-slop frontend)** để tạo ra một giao diện tối giản, sang trọng, đẳng cấp như Figma và Laxis thật:

### A. Tái Cấu Trúc Sidebar Trái (`Sidebar.js` & CSS)
- **Top Brand:** Logo Laxis (vector wave xanh) + chữ Laxis + nút thu gọn sidebar nét mảnh.
- **Menu Items:** Danh sách với icon SVG hiện đại, font 14px, hover effect êm dịu:
  - 📹 `Meetings` (danh sách cuộc họp)
  - ✅ `Tasks` (bảng quản lý công việc)
  - 👥 `Shared with me` (cuộc họp được chia sẻ)
  - 📁 `Folders` (thư mục phân loại)
  - ✨ `AI Templates` (mẫu gợi ý AI)
  - 📖 `Knowledge Sources` (nguồn tri thức)
  - ⌨️ `Voice Keyboard` (nhập liệu giọng nói)
- **Bottom Quota Card:** Widget hình hộp bo góc xám nhạt:
  - Dòng chữ `Basic Plan` kèm thanh tiến trình `25 / 300 min` màu xanh thương hiệu.
  - 2 nút bấm: `⭐ Earn Premium` (nền vàng nhạt sang trọng) và `Upgrade` (nền xanh đậm).
- **User Profile Row:** Avatar số `1` tròn viền tím nhạt, tên hiển thị `11a2.23. Quốc minh`, email phụ bên dưới và mũi tên dropdown.

### B. Header Cuộc Họp & Thanh Tabs (`MeetingDetail.js`)
- **Header:**
  - Nút quay lại `<` tối giản.
  - Tiêu đề cuộc họp: Font lớn 22px bold, cho phép click để đổi tên nhanh inline.
  - Dòng metadata: `📅 Wed, Nov 25, 2026 · 🕒 9:38 AM`.
  - Nút `Share` viền mảnh với icon chia sẻ + nút `...` tùy chọn.
- **Sub-Tabs:**
  - `📄 Notes` (active với line xanh dương dưới chân).
  - `☑️ Tasks 2` (có badge số đếm task hình viên thuốc bo tròn).
  - `🕸️ Mind map` (tab sơ đồ tư duy trực quan).
  - `📋 Biên bản` (tab biên bản hành chính chuẩn DOCX).
- **Rich Text Toolbar:**
  - Thanh công cụ soạn thảo thanh mảnh: `B` (In đậm), `I` (In nghiêng), Bullet list, Numbered list.
  - Bên phải: Nút dropdown `≡ Polished v` để chọn giọng văn tóm tắt.

### C. Canvas Hiển Thị Nội Dung (Document View)
Trình bày tài liệu như một trang Word / Notion cao cấp:
- **`✨ Overview`**: Tóm tắt tổng quan với font chữ 15px, dãn dòng 1.6, màu chữ `#334155`.
- **`✅ Action Items`**: Các đầu việc cụ thể với tên người phụ trách in đậm phía trước (`• Quốc Minh: ...`).
- **`💡 Topics`**: Từng chủ đề được làm nổi bật bằng tiêu đề phụ (`Lưu trữ hồ sơ thanh toán`, `Ngày ghi nhận trên hệ thống`...), bên dưới là các gạch đầu dòng phân tích chi tiết.

### D. Floating Bottom Dock Player (Thanh Điều Khiển Nổi)
- Thiết kế thanh dock nằm lơ lửng ở đáy màn hình giữa trang với hiệu ứng kính mờ (Glassmorphism):
  - Nền: `rgba(255, 255, 255, 0.95)`, viền mảnh `1px solid rgba(226, 232, 240, 0.8)`, `backdrop-filter: blur(12px)`.
  - Đổ bóng mềm: `box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.08)`.
  - Bộ phát audio: Nút `▶ Play`, thanh thời gian `00:00 / 31:01`, tốc độ `1x`.
  - Nút ghi âm nổi: `● Record` với chấm đỏ trực quan.
  - Nút bật/tắt transcript: `≡ Transcript ^`.
  - Ô tương tác AI: `✨ Ask about this meeting... / templates` cho phép gõ câu hỏi nhanh ngay trên thanh dock.

---

## 3. GIAI ĐOẠN 3: CƠ CHẾ TỰ ĐỘNG DETECT NGÔN NGỮ (Auto Language Detection)

### Giải Pháp Tự Động Hóa 100%:
1. **Ở Tầng Whisper (Groq Cloud):**
   - Chuyển tham số `language` sang chế độ tự nhận diện: khi `language="auto"` hoặc không truyền, Whisper tự động phân tích 30 giây đầu của âm thanh và trả về ngôn ngữ phát hiện được (`transcript.language -> 'vi', 'en'`).
   - Lưu mã ngôn ngữ tự động phát hiện vào cơ sở dữ liệu.
2. **Ở Tầng Phân Tích AI (LLM Insights):**
   - Cập nhật System Prompt thông minh:
     *"Tự động nhận diện ngôn ngữ chính của transcript (Tiếng Việt hoặc Tiếng Anh). Nếu transcript là tiếng Việt, toàn bộ tiêu đề, tóm tắt, action items, biên bản PHẢI viết bằng tiếng Việt. Nếu transcript là tiếng Anh, toàn bộ nội dung PHẢI viết bằng tiếng Anh. Tuyệt đối không cần người dùng chỉ định trước."*
3. **Ở Tầng Giao Diện (Frontend):**
   - Loại bỏ hoàn toàn dropdown bắt buộc chọn ngôn ngữ ở modal tạo mới cuộc họp và thanh LiveCaptions. Mặc định là `🌐 Tự động nhận diện (Auto-detect)`.

---

## 4. CHIẾN LƯỢC BẢO VỆ TOKEN GROQ: FALLBACK & BACKOFF + ZERO-TOKEN CACHING

Theo yêu cầu của người dùng, tích hợp sâu **2 cơ chế phòng thủ token** vào kiến trúc hệ thống:

### A. Cơ Chế Fallback & Exponential Backoff Tự Động (Chống 429 TPM Limit)
- **Thực tế:** Tài khoản Groq có trần **8,000 Tokens/phút (TPM)** cho LLM.
- **Giải pháp:**
  1. **Bắt lỗi 429 thông minh:** Khi API trả về `429 RateLimitError` hoặc `503 Overloaded`, code không bao giờ văng crash mà tự động kích hoạt **Exponential Backoff** (chờ 3s $\rightarrow$ 6s $\rightarrow$ 12s theo thời gian hồi phục của Groq).
  2. **Chuỗi Fallback tự động:**
     - Mô hình chính: **`qwen/qwen3.8-27b`** (chất lượng tiếng Việt cao nhất).
     - Nếu `qwen` bị nghẽn: tự động failover ngay sang mô hình thứ 2 **`openai/gpt-oss-20b`** (nhẹ, nhanh, hạn mức riêng biệt).
     - Đảm bảo phiên họp dài không bao giờ bị đứt gãy luồng xử lý AI.

### B. Lưu Trữ Vĩnh Viễn & Zero-Token Caching (SQLite Persisted)
- **Nguyên tắc "Xử lý 1 lần, Đọc vĩnh viễn" (Process Once, Read Forever):**
  - Groq API chỉ được gọi **đúng 1 lần duy nhất** lúc kết thúc cuộc họp để tạo Transcript, phân vai người nói, và sinh Báo cáo.
  - Ngay sau đó, $100\%$ kết quả được ghi vào database SQLite (`database.db`).
- **Các thao tác sau đây tiêu tốn CHÍNH XÁC 0 TOKEN GROQ:**
  - Mở xem lại bất kỳ cuộc họp cũ nào trong danh sách.
  - Chuyển qua lại giữa các tab: `Notes`, `Tasks`, `Mind map`, `Biên bản`.
  - Xuất file Word (`.docx`), xuất Markdown (`.md`), xuất Text (`.txt`).
  - Đổi tên người nói (Quick Rename Speaker) $\rightarrow$ Cập nhật trực tiếp DB.
  - Quản lý công việc (Đánh dấu hoàn thành, thêm task mới) $\rightarrow$ Cập nhật trực tiếp DB.

---

## 5. Kế Hoạch Triển Khai Từng File (Proposed Code Changes)

### Component: Desktop App (.exe) Launcher
- **[NEW] `launcher.py`**: Script khởi tạo ứng dụng native window bằng Edge WebView2, quản lý vòng đời của FastAPI và Next.js ngầm.
- **[NEW] `build_exe.ps1`**: Script 1-click đóng gói `Laxis.exe` bằng PyInstaller kèm icon.
- **[NEW] `run_app.bat`**: Shortcut chạy nhanh 1-click không cần compile.

### Component: Frontend UI Redesign (`frontend_v2/`)
- **[MODIFY] `frontend_v2/src/styles/tokens.css`**: Cập nhật bộ màu Laxis (xanh Laxis `#2563EB`, nền sidebar `#F8FAFC`, dock shadow).
- **[MODIFY] `frontend_v2/src/components/Sidebar.js`**: Replicate đầy đủ logo Laxis, menu 7 mục, quota card `Basic Plan 25/300 min`, user profile card.
- **[MODIFY] `frontend_v2/src/components/MeetingDetail.js`**: Header tinh gọn, sub-tabs `Notes | Tasks | Mind map | Biên bản`, rich text toolbar.
- **[MODIFY] `frontend_v2/src/components/Report.js`**: Render cấu trúc chuẩn `✨ Overview`, `✅ Action Items` (đậm tên người), `💡 Topics` phân nhánh.
- **[NEW] `frontend_v2/src/components/FloatingDockPlayer.js`**: Component thanh dock nổi ở đáy màn hình với player, record button, ask input pill.
- **[MODIFY] `frontend_v2/src/styles/detail.css` & `tokens.css`**: Toàn bộ styling hiện đại, tinh gọn theo taste-skill.

### Component: Auto Language Detection & Token Shield (`backend/`)
- **[MODIFY] `backend/stt_service.py`**:
  - Hỗ trợ `language="auto"`, Whisper tự detect.
  - Tích hợp chuỗi fallback: `qwen/qwen3.8-27b` $\rightarrow$ `openai/gpt-oss-20b` kèm exponential backoff.
  - Thuật toán nhịp nghỉ `asyncio.sleep(4s)` giữa các chunk để không bao giờ vượt 8,000 TPM.
- **[MODIFY] `backend/main.py`**:
  - Chấp nhận `language="auto"`.
  - Đảm bảo $100\%$ endpoints đọc và xuất dữ liệu từ DB (Zero Token Groq).

---

## 6. Verification Plan (Kiểm Thử & Nghiệm Thu)

| Mục kiểm thử | Cách thức xác thực | Kết quả mong đợi |
|---|---|---|
| **1. Khởi động 1-Click EXE** | Double click `Laxis.exe` (hoặc `run_app.bat`). | Cửa sổ Desktop App mở lên mượt mà, không có cửa sổ đen terminal, backend và frontend tự kết nối. Khi đóng cửa sổ, tất cả process tự ngắt. |
| **2. Kiểm tra UI bám sát ảnh Laxis** | Mở meeting bất kỳ và so sánh với ảnh `media_1795580701352_db6e52eb.jpg`. | Khớp $100\%$ sidebar, quota card, user avatar, header, toolbar, các icon `✨`, `✅`, `💡` và Floating Dock Player nổi ở đáy. |
| **3. Kiểm tra Auto Language Detect** | Ghi âm hoặc upload file mà không chọn ngôn ngữ. | Hệ thống tự nhận diện đúng ngôn ngữ audio; sinh báo cáo tương ứng. |
| **4. Kiểm tra Zero-Token Caching** | Mở 1 cuộc họp có sẵn, chuyển tab, bấm xuất Word, đổi tên speaker. | Thực hiện tức thì, không có bất kỳ request nào gửi lên Groq (0 token tiêu tốn). |
| **5. Kiểm tra Fallback 429** | Giả lập lỗi 429 trên model chính. | Hệ thống tự động chuyển sang model thứ hai và hoàn thành báo cáo. |

---

## 7. Lộ Trình Thực Hiện (Checklist)

- [x] **Giai đoạn 1:** Xây dựng Desktop Launcher (`launcher.py`, `build_exe.ps1`, `run_app.bat`); script đóng gói backend, frontend standalone, Node và FFmpeg.
- [ ] Biên dịch `Laxis.exe` và xác nhận WebView2 Runtime trên máy Windows đích.
- [ ] **Giai đoạn 2:** Redesign toàn diện Frontend chuẩn Laxis:
  - [x] Sidebar chuẩn Laxis (Quota widget, user info, 7 menu items).
  - [x] Header, Tabs (`Notes`, `Tasks`, `Mind map`, `Biên bản`) và Toolbar.
  - [x] Nối `FloatingDockPlayer` vào playback, record, transcript drawer và Ask AI.
  - [x] Canvas `✨ Overview`, `✅ Action Items`, `💡 Topics`; không tự gán owner khi dữ liệu trống.
- [x] **Giai đoạn 3:** Whisper auto-detect cho upload và audio ghi âm live; fallback/backoff insight có sẵn, thêm nhịp nghỉ 4 giây giữa các chunk audio.
- [ ] **Giai đoạn 4:** Build app và nghiệm thu end-to-end.

> **Lưu ý hạn mức Groq (25/11/2026):** Tài liệu Groq hiện liệt kê 8K TPM cho cả `qwen/qwen3.8-27b` và `openai/gpt-oss-20b`; fallback model không đảm bảo có quota TPM riêng. Backoff giúp chờ quota hồi phục, nhưng không bảo đảm một cuộc họp dài luôn hoàn tất trong cùng cửa sổ quota.

> **Trạng thái build lần này:** `next build` đã chạy thành công sau khi retry theo thông báo của Next.js. Chưa tạo được `Laxis.exe`: cài `pywebview`/`PyInstaller` bị treo khi lấy wheel từ package registry trong môi trường hiện tại. Next.js cũng yêu cầu nâng cấp bảo mật dependency; nâng cấp cần chốt riêng trước khi đổi phiên bản. Chạy lại `build_exe.ps1` khi registry truy cập được; sau đó kiểm tra WebView2 và vòng đời process trên Windows.
