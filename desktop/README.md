# Laxis Desktop (Electron + NSIS installer)

## Kiến trúc
- Electron main (`src/main.ts`) tự tìm port trống, spawn:
  - `resources/server/dist/index.js` bằng `resources/runtime/node.exe` (Node backend Fastify, ĐÃ build sẵn — không phụ thuộc Node cài trên máy user)
  - `resources/frontend/server.js` bằng `node.exe` (Next.js standalone + static)
  - `resources/stt-worker/stt-worker.exe` (onedir Python GPU STT sidecar, model Zipformer trong `resources/models/`)
- Preload (`src/preload.ts`) expose `window.__LAXIS__ = { apiBaseUrl, isElectron }`.
- Dữ liệu người dùng: `%LOCALAPPDATA%\LaxisAssistant` (DB, audio, logs, backups, models). Có thể đặt `GROQ_API_KEY` trong `%LOCALAPPDATA%\LaxisAssistant\.env`; không có key vẫn dùng được local STT (report AI cần Groq hoặc retry sau).
- Microphone permission được cấp qua `session.setPermissionRequestHandler` cho app local.

## Build installer
```powershell
powershell -ExecutionPolicy Bypass -File .\desktop\build-installer.ps1
```
Script build frontend production (standalone + copy static/public), build server (`server/dist`), build `stt-worker` onedir nếu chưa có, copy `node.exe`, rồi chạy `electron-builder --win nsis --x64` tạo:
`desktop\release\Laxis-Setup-<version>.exe`

> Lưu ý: output của electron-builder là `desktop\release`, tách khỏi `desktop\dist` (nơi tsc biên dịch `main.js`/`preload.js`) để tránh `files: dist/**/*` đóng gói nhầm installer/win-unpacked vào `app.asar`.

## Cài đặt / gỡ
- NSIS per-user (`perMachine: false`), không cần admin; cho phép đổi thư mục cài, tạo shortcut Desktop/Start Menu.
- Gỡ cài đặt mặc định **không xóa** `%LOCALAPPDATA%\LaxisAssistant` (dữ liệu người dùng an toàn).

## Giới hạn hiện tại (residual)
- Chưa có first-run wizard đầy đủ (tải model, nhập Groq key UI, test mic) — hiện cấu hình `.env` thủ công trong `%LOCALAPPDATA%\LaxisAssistant`.
- Chưa bật auto-update feed (`electron-updater` chưa gọi) và chưa ký số installer (SmartScreen sẽ cảnh báo Unknown publisher).
- Installer không bundle faster-whisper trong model; dùng Zipformer CPU (~32MB, bundled) hoặc cần download faster-whisper/model qua `stt-worker/download_models.py` vào thư mục models.
- Electron app chạy backend/frontend dưới dạng tiến trình con HTTP localhost (port động) thay vì static export + `app://` — đơn giản và ổn định hơn cho bản đầu.
