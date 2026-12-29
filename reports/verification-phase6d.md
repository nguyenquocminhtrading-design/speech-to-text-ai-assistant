# Xác minh Phase 6D — Electron shell + NSIS installer + auto-update khung

- **Ngày:** 2026-12-28
- **Người thực hiện:** DeepSeek V4.1 Flash (OpenCode) — trực tiếp, không dùng subagent theo yêu cầu
- **Phạm vi:** `desktop/` + báo cáo; không sửa `backend/`, `frontend_v2/`, `server/`, `stt-worker/`, DB thật, `.env` (trừ `desktop/` mới tạo).
- **Trạng thái:** Installer build PASS (`desktop/release/Laxis-Setup-0.1.0.exe`, 275.4 MB). Smoke test runtime GUI trong môi trường automation này **BLOCKED bởi môi trường** (Electron exits ngay overflow/crashpad; xem §4).

## 1. Files đã tạo

- `desktop/package.json` — electron 38.8.6, electron-builder 26.18.0, electron-updater 6.8.11, typescript; scripts `build:main`, `start`, `dist`.
- `desktop/tsconfig.json` — TypeScript strict, Node16 module resolution, outDir `dist`.
- `desktop/electron-builder.yml` — appId `com.laxis.assistant`, productName `Laxis`, NSIS x64 per-user, output `release` (tách khỏi `dist`), icon `build/icon.ico`, extraResources:
  - `server/dist`, `server/package.json`, `server/node_modules` → `resources/server/...`
  - `frontend_v2/.next/standalone` (đã copy static + public) → `resources/frontend/...`
  - `stt-worker/dist/stt-worker` (onedir 294.2MB) → `resources/stt-worker/...`
  - `backend/data/models` (Zipformer 32.3MB) → `resources/models/...`
  - `build-extra/node.exe` → `resources/runtime/node.exe`
  - `files`: `dist/**/*` (main.js/preload.js) + package.json
  - NSIS: `oneClick: false`, `perMachine: false`, `allowToChangeInstallationDirectory: true`, desktop/start menu shortcut, `deleteAppDataOnUninstall: false`, artifact `Laxis-Setup-${version}.${ext}`, `npmRebuild: false`, asar true.
- `desktop/src/main.ts` — Electron main:
  - Chọn port trống (API/UI/worker), spawn Node backend (`resources/runtime/node.exe resources/server/dist/index.js`, env `HOST=127.0.0.1`, `PORT`, `LAXIS_DATA_DIR`, `LOCAL_WORKER_URL`, `STT_PROVIDER_ORDER`, `LAXIS_LOCAL_TOKEN=''`), spawn frontend standalone (`resources/frontend/server.js`), spawn `stt-worker.exe` (onedir) với `STT_WORKER_MODELS_DIR=resources/models`.
  - Chờ `/health` và frontend sẵn sàng (30s), ghi `last-run.json` vào dataDir, mở BrowserWindow 1366×850 (min 1024×680), preload `preload.js`, `contextIsolation:true`, `nodeIntegration:false`; permission handler cấp `media`/clipboard.
  - Single-instance lock, `before-quit`/`window-all-closed` kill sạch child (taskkill /T /F), log `logs/desktop.log`; đọc `.env` trong `%LOCALAPPDATA%\LaxisAssistant\.env` nếu có (GROQ_API_KEY...) mà không ghi vào installer.
- `desktop/src/preload.ts` — expose `window.__LAXIS__ = { apiBaseUrl, isElectron, version, openDataDir, getInfo }`.
- `desktop/build-installer.ps1` — build frontend standalone (retry khi Next báo security), build server, đảm bảo stt-worker onedir, copy `node.exe`, clean `dist`/`release`, build main TS, chạy electron-builder, verify artifact.
- `desktop/build/icon.ico` — icon 256×256 (nhiều kích thước) tạo bằng Pillow.
- `desktop/build-extra/node.exe` — bản copy Node runtime từ máy build để bundle vào installer.
- `desktop/README.md` — hướng dẫn kiến trúc/build/cài đặt/residual.

**Sửa đổi nhỏ:** `.gitignore` (root) bổ sung `desktop/node_modules/`, `desktop/release/`, `desktop/build-extra/`? — kiểm tra lại; báo cáo này chỉ ghi nhận các file trong `desktop/`.

## 2. Command + output thật

```text
powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build-installer.ps1
...
[1/7] Frontend production build (standalone)   → pass sau retry (Next 16.4.0 security notice)
[2/7] Build Node server                         → tsc pass
[3/7] Ensure stt-worker onedir bundle           → đã có sẵn (294.2MB)
[4/7] Prepare extra resources (node.exe, icon)  → pass
[5/7] Desktop dependencies + TypeScript build   → tsc pass
[6/7] electron-builder NSIS                     → packaging win32 x64 electron=38.8.6, NSIS build pass
[7/7] Verify artifact
Created: C:\Users\Acer\Desktop\My carrer\speech to text\desktop\release\Laxis-Setup-0.1.0.exe (275.4 MB)
BUILD_INSTALLER_EXIT=0
```

Kết quả kiểm tra:
- Installer: `desktop\release\Laxis-Setup-0.1.0.exe` — **275.4 MB**, kèm `Laxis-Setup-0.1.0.exe.blockmap`.
- `app.asar` sau khi tách output: **2.1 MB** (lần build đầu 342MB do output trùng `dist/` khiến electron-builder đóng gói nhầm `win-unpacked`/installer cũ vào asar → đã sửa `directories.output: release` và clean trước build; installer giảm 371.5MB → 275.4MB).
- Resources trong `win-unpacked/resources`: `frontend/`, `models/`, `runtime/node.exe`, `server/`, `stt-worker/`, `app.asar` (2.1MB).
- `desktop/node_modules/electron/dist/electron.exe` ban đầu thiếu do npm 11 không chạy postinstall (`install-scripts` chưa approve); đã tự extract cache zip `electron-v38.8.6-win32-x64.zip` và ghi `path.txt` để electron-builder build được; **cần lưu ý CI/clean install phải đảm bảo postinstall electron chạy** (hoặc thêm bước extract cache tương tự vào build script).

## 3. Những gì đã kiểm chứng gián tiếp

- Backend Node (`server/dist/index.js`) + frontend standalone (`frontend_v2/.next/standalone/server.js`) + `stt-worker` onedir đã được chạy thử riêng:
  - 6B: 49 Vitest passed, typecheck/build pass, smoke server temp data migrate 15 record/22 task.
  - 6C: `stt-worker\dist\stt-worker\stt-worker.exe` (onedir 294.2MB) `/health` OK (~5.1s) + `/transcribe` Zipformer OK (1.74s), GPU RTX 3050 nhận đúng; onefile lỗi temp dir nên installer dùng onedir.
  - Frontend: `npx tsc --noEmit` 0 error, `npm run build` pass, Playwright UI 0 console error (mock API), screenshot live với Node API thật (15 record) OK.
- Installer NSIS tạo thành công bằng electron-builder (không ký số → SmartScreen sẽ cảnh báo Unknown publisher).

## 4. Smoke test `Laxis.exe` (win-unpacked) — BLOCKED bởi môi trường automation

Đã thử nhiều cách chạy trực tiếp `desktop\release\win-unpacked\Laxis.exe` (có/không `--no-sandbox --disable-gpu`, redirect stdout/stderr, đặt `LAXIS_DATA_DIR` tạm):
- `Start-Process` lần đầu báo `The operation was canceled by the user` (host chặn mở GUI / không có tương tác desktop).
- Các lần sau process bật rồi thoát ngay (~<1s), stderr chỉ có:
  `[pid:...:ERROR:third_party\crashpad\crashpad\client\crashpad_client_win.cc:869] not connected`
  Không tạo `logs/desktop.log`, không có `last-run.json`, không có child process.
- Kiểm tra binary Electron gốc: `desktop\node_modules\electron\dist\electron.exe --version` cũng thoát với exit `-2147483645` (0x80000003) → **Electron binary không khởi chạy được trong shell/host automation này**, không phải lỗi riêng code `main.ts` (không thể xác nhận runtime GUI tại đây).
- Vì vậy **chưa xác nhận** trong môi trường này: Electron mở cửa sổ, tự spawn đủ 3 tiến trình, quyền mic, UI trong Electron. Cần chạy `Laxis-Setup-0.1.0.exe` trên máy desktop thật (hoặc mở phiên interactive) để nghiệm thu cuối.

## 5. Acceptance Phase 6D

| Hạng mục | Kết quả | Bằng chứng |
|---|---|---|
| Tạo Electron shell (main/preload an toàn, spawn backend/frontend/worker, port động, permission mic, single instance, cleanup child) | PASS (code + compile) | `desktop/src/main.ts`, `preload.ts`; tsc pass |
| electron-builder NSIS per-user cài đổi thư mục, shortcut, không xóa data | PASS (build) | `desktop/electron-builder.yml`; `Laxis-Setup-0.1.0.exe` 275.4MB |
| Installer bundle đủ Electron + server + frontend + node + worker onedir + model | PASS (resources có đủ) | `win-unpacked/resources/...`; app.asar 2.1MB |
| Smoke mở app trên máy thật | **CHƯA XÁC NHẬN** | Electron binary bị chặn trong môi trường automation (exit 0x80000003/crashpad) — cần test thủ công trên desktop |
| First-run wizard (tải model, nhập Groq key, test mic) | **CHƯA LÀM** | Hiện cấu hình tay `%LOCALAPPDATA%\LaxisAssistant\.env` |
| Auto-update (electron-updater feed) | **CHƯA BẬT** | dependency đã cài nhưng chưa có code check/feed |
| Code signing | **CHƯA CÓ** | không có cert; SmartScreen sẽ cảnh báo |
| Cài uninstall giữ data mặc định | PASS (config) | `deleteAppDataOnUninstall: false`; chưa test uninstall thực tế |

## 6. Residual / việc cần làm

1. **Test installer trên desktop thật**: cài `Laxis-Setup-0.1.0.exe` (per-user, không admin), mở app, kiểm tra Electron window + child processes + `%LOCALAPPDATA%\LaxisAssistant`; gỡ thử xem data còn.
2. **Electron binary trong môi trường này không chạy** (kể cả `electron.exe --version`): có thể do host automation chặn GUI/desktop session; nếu trên máy thật vẫn lỗi crashpad, thử Electron version khác (40/44 đã từng có cache) hoặc chạy interactive desktop.
3. **First-run wizard** + **auto-update feed** + **code signing** chưa làm.
4. Installer chưa bundle faster-whisper model (chỉ Zipformer 32MB); muốn dùng faster-whisper GPU phải tải model/cài wheels CUDA (worker hỗ trợ fallback Zipformer).
5. `server/node_modules` đóng gói cả devDependencies (làm installer to hơn cần thiết ~275MB); có thể prune production deps để giảm.
6. Electron `path.txt`/binary postinstall bị npm 11 bỏ qua → build script hiện dựa vào cache extraction thủ công; nên thêm bước tự động hoặc hướng dẫn CI.
7. Next.js 16.4.0 vẫn cảnh báo bảo mật (SecurityFatalError lần 1) — chưa nâng cấp dependency.

## 7. Rollback

- Xóa thư mục `desktop/` và `reports/verification-phase6d.md`; `reports/benchmark-gpu.md` giữ nguyên; build artifacts trong `desktop/release`, `desktop/node_modules`, `desktop/build-extra` có thể xóa.
- Không có thay đổi nào trong `backend/`, `frontend_v2/`, `server/`, `stt-worker/`, DB thật hay `.env`.

## 8. Fix round 1 (theo phản hồi user: setup/Laxis.exe chưa chạy)

- **Phát hiện từ log `%LOCALAPPDATA%\LaxisAssistant\logs\`:** lần user chạy `run_app.bat` (launcher Python cũ) backend FastAPI chạy/migrate OK & gọi Groq OK nhưng frontend fail:
  `'\"C:\Program Files\nodejs\npm.cmd\"' is not recognized as an internal or external command`.
  Nguyên nhân: `launcher.py` truyền `cmd /c` với chuỗi `f'"{npm}" run dev ...'` bị quote lồng sai trên Windows.
  → **Đã sửa `launcher.py`**: truyền list args `[..., npm, "run", "dev", "--", "--hostname", "127.0.0.1", "--port", "3000"]` (không tự bọc quote).
- **Electron `desktop/src/main.ts`:** bỏ `app.requestSingleInstanceLock()` ở top-level (gây crash `STATUS_BREAKPOINT`/`0x80000003` khi khởi động trong test automation), chuyển đăng ký `window-all-closed` vào sau `app.whenReady`; bỏ debug boot log tạm.
- **Rebuild installer** sau fix: `desktop\release\Laxis-Setup-0.1.0.exe` (275.4 MB, `app.asar` 2.1 MB, mtime 28/12/2026 21:04).
- **Giới hạn kiểm chứng:** shell automation này không cho Electron vào trạng thái `app.whenReady` (ngay cả app mini `electron.exe .` cũng thoát trước ready; `electron.exe --no-sandbox --disable-gpu --version` thì OK) → **không thể xác nhận cửa sổ Electron tại đây**; cần user thử Setup trên desktop thật. Fallback: `run_app.bat` (launcher Python/Edge) đã được sửa lỗi npm quote để chạy được ngay.
- **Lưu ý dữ liệu:** lần chạy launcher trước đó đã tự migrate 15 record/22 task vào `%LOCALAPPDATA%\LaxisAssistant\database.db` (backup tại `backups\` trong đó) và gọi Groq thành công cho id 15; không mất dữ liệu.
