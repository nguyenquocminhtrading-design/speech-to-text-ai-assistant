# =====================================================================
# start-dev.ps1 — Khởi động an toàn backend (FastAPI :8000) + frontend (Next.js :3000)
# Chống tái phát lỗi: port 8000 bị process khác chiếm (ví dụ python -m http.server
# của dự án khác) khiến mọi API call từ frontend trả 404 và record không lưu meeting.
#
# Cách dùng:
#   powershell -ExecutionPolicy Bypass -File .\start-dev.ps1            # hỏi trước khi kill
#   powershell -ExecutionPolicy Bypass -File .\start-dev.ps1 -KillStale # tự kill không hỏi
#   powershell -ExecutionPolicy Bypass -File .\start-dev.ps1 -BackendOnly
# =====================================================================
param(
    [switch]$KillStale,
    [switch]$BackendOnly
)

$ErrorActionPreference = 'Continue'
$Root = $PSScriptRoot
$BackendDir = Join-Path $Root 'backend'
$FrontendDir = Join-Path $Root 'frontend_v2'

function Get-PortPids([int]$Port) {
    $pids = @()
    foreach ($line in (netstat -ano | Select-String "[:\.]$Port\s+.*LISTENING")) {
        $procId = ($line.ToString().Trim() -split '\s+')[-1]
        if ($procId -match '^\d+$') { $pids += [int]$procId }
    }
    return $pids | Select-Object -Unique
}

function Show-ProcessInfo([int]$ProcId) {
    try {
        $proc = Get-Process -Id $ProcId -ErrorAction Stop
        return "$($proc.ProcessName) (PID $ProcId)"
    } catch { return "PID $ProcId" }
}

# ---------- B1: Đảm bảo port 8000 còn trống ----------
$stale = Get-PortPids 8000
if ($stale.Count -gt 0) {
    Write-Host "!! Port 8000 dang bi chiem boi:" -ForegroundColor Yellow
    foreach ($p in $stale) { Write-Host ("   - " + (Show-ProcessInfo $p)) -ForegroundColor Yellow }
    $mayKill = $KillStale
    if (-not $mayKill) {
        $answer = Read-Host "Kill cac process nay de backend chay duoc? (y/N)"
        $mayKill = ($answer -eq 'y' -or $answer -eq 'Y')
    }
    if ($mayKill) {
        foreach ($p in $stale) {
            try { Stop-Process -Id $p -Force -ErrorAction Stop; Write-Host "   Da kill PID $p" -ForegroundColor Green }
            catch { Write-Host "   Khong kill duoc PID ${p}: $($_.Exception.Message)" -ForegroundColor Red }
        }
        Start-Sleep -Seconds 1
        if ((Get-PortPids 8000).Count -gt 0) {
            Write-Host "Port 8000 van bi chiem — DUNG lai. Hay xu ly thu cong: netstat -ano | findstr :8000" -ForegroundColor Red
            exit 1
        }
    } else {
        Write-Host "DUNG lai (khong kill). Backend khong the bind port 8000." -ForegroundColor Red
        exit 1
    }
} else {
    Write-Host "OK: Port 8000 trong." -ForegroundColor Green
}

# ---------- B2: Start backend ----------
Write-Host ">> Start backend: uvicorn main:app --port 8000 ..." -ForegroundColor Cyan
Start-Process -FilePath "python" -ArgumentList "-m","uvicorn","main:app","--host","0.0.0.0","--port","8000" -WorkingDirectory $BackendDir -WindowStyle Normal

# ---------- B3: Verify /health ----------
$healthy = $false
foreach ($i in 1..20) {
    Start-Sleep -Seconds 1
    try {
        $h = Invoke-RestMethod -Uri 'http://localhost:8000/health' -TimeoutSec 2
        Write-Host "OK: Backend UP - /health -> $($h | ConvertTo-Json -Compress)" -ForegroundColor Green
        $healthy = $true
        break
    } catch { }
}
if (-not $healthy) {
    Write-Host "CANH BAO: Backend chua respond /health sau 20 giay. Kiem tra cua so uvicorn vua mo." -ForegroundColor Red
}

# ---------- B4: Start frontend ----------
if (-not $BackendOnly) {
    Write-Host ">> Start frontend: npm run dev (:3000) ..." -ForegroundColor Cyan
    Start-Process -FilePath "cmd" -ArgumentList "/c","npm run dev" -WorkingDirectory $FrontendDir -WindowStyle Normal
    Write-Host ">> Mo http://localhost:3000 sau khi Next.js san sang." -ForegroundColor Cyan
}

Write-Host ""
Write-Host "Xong. Kiem tra nhanh:" -ForegroundColor Green
Write-Host "   GET http://localhost:8000/health  -> {""status"":""ok""}"
Write-Host "   Mo http://localhost:3000 -> New Note -> thu âm ~30s -> STOP -> meeting moi phai xuat hien"
