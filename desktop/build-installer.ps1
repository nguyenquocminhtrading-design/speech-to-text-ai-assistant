$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$Desktop = Join-Path $Root 'desktop'
$Frontend = Join-Path $Root 'frontend_v2'
$Server = Join-Path $Root 'server'
$Worker = Join-Path $Root 'stt-worker'

function Invoke-InDir([string]$Dir, [string]$Command, [string[]]$ArgsList) {
    Push-Location $Dir
    try {
        & $Command @ArgsList
        if ($LASTEXITCODE -ne 0) { throw "Command failed ($LASTEXITCODE): $Command $($ArgsList -join ' ') in $Dir" }
    } finally { Pop-Location }
}

Write-Host '[1/7] Frontend production build (standalone)'
Push-Location $Frontend
try {
    $env:NEXT_PUBLIC_API_BASE_URL = ''
    & npm run build
    if ($LASTEXITCODE -ne 0) {
        Write-Host 'Retrying Next.js build after security/advisory notice...'
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw 'Next.js build failed twice' }
    }
} finally {
    Remove-Item Env:\NEXT_PUBLIC_API_BASE_URL -ErrorAction SilentlyContinue
    Pop-Location
}
$Standalone = Join-Path $Frontend '.next\standalone'
if (-not (Test-Path (Join-Path $Standalone 'server.js'))) { throw 'Standalone server.js missing' }
$StandaloneNext = Join-Path $Standalone '.next'
New-Item -ItemType Directory -Path $StandaloneNext -Force | Out-Null
$StaticTarget = Join-Path $StandaloneNext 'static'
if (Test-Path $StaticTarget) { Remove-Item -LiteralPath $StaticTarget -Recurse -Force }
Copy-Item -LiteralPath (Join-Path $Frontend '.next\static') -Destination $StaticTarget -Recurse -Force
$PublicSrc = Join-Path $Frontend 'public'
if (Test-Path $PublicSrc) {
    $PublicDst = Join-Path $Standalone 'public'
    if (Test-Path $PublicDst) { Remove-Item -LiteralPath $PublicDst -Recurse -Force }
    Copy-Item -LiteralPath $PublicSrc -Destination $PublicDst -Recurse -Force
}

Write-Host '[2/7] Build Node server'
Invoke-InDir $Server 'npm' @('run', 'build')
if (-not (Test-Path (Join-Path $Server 'dist\index.js'))) { throw 'server/dist/index.js missing' }

Write-Host '[3/7] Ensure stt-worker onedir bundle'
$WorkerExe = Join-Path $Worker 'dist\stt-worker\stt-worker.exe'
if (-not (Test-Path $WorkerExe)) {
    Invoke-InDir $Worker 'powershell' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Worker 'build.ps1'), '-Mode', 'onedir')
}
if (-not (Test-Path $WorkerExe)) { throw 'stt-worker.exe onedir missing' }

Write-Host '[4/7] Prepare extra resources (node.exe, ffmpeg, icon)'
$ExtraDir = Join-Path $Desktop 'build-extra'
$BuildDir = Join-Path $Desktop 'build'
New-Item -ItemType Directory -Path $ExtraDir -Force | Out-Null
New-Item -ItemType Directory -Path $BuildDir -Force | Out-Null
$NodeCmd = Get-Command 'node.exe' -ErrorAction Stop
Copy-Item -LiteralPath $NodeCmd.Source -Destination (Join-Path $ExtraDir 'node.exe') -Force
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Desktop 'prepare-ffmpeg.ps1')
if ($LASTEXITCODE -ne 0) { throw 'prepare-ffmpeg.ps1 failed' }
if (-not (Test-Path (Join-Path $BuildDir 'icon.ico'))) {
    throw 'desktop/build/icon.ico (>=256x256) is missing'
}

Write-Host '[5/7] Desktop dependencies + TypeScript build'
Push-Location $Desktop
try {
    if (-not (Test-Path (Join-Path $Desktop 'node_modules\electron\package.json'))) {
        & npm install
        if ($LASTEXITCODE -ne 0) { throw 'desktop npm install failed' }
    }
    if (Test-Path (Join-Path $Desktop 'dist')) { Remove-Item -LiteralPath (Join-Path $Desktop 'dist') -Recurse -Force }
    if (Test-Path (Join-Path $Desktop 'release')) { Remove-Item -LiteralPath (Join-Path $Desktop 'release') -Recurse -Force }
    & npm run 'build:main'
    if ($LASTEXITCODE -ne 0) { throw 'desktop tsc failed' }
} finally { Pop-Location }

Write-Host '[6/7] electron-builder portable'
Push-Location $Desktop
try {
    $env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
    & npx electron-builder --win portable --x64 --publish never
    if ($LASTEXITCODE -ne 0) { throw 'electron-builder failed' }
} finally {
    Remove-Item Env:\CSC_IDENTITY_AUTO_DISCOVERY -ErrorAction SilentlyContinue
    Pop-Location
}

Write-Host '[7/7] Verify artifact'
$Portable = Get-ChildItem (Join-Path $Desktop 'release') -Filter 'Laxis-Portable-*.exe' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $Portable) { throw 'Laxis-Portable-*.exe not found' }
Write-Host ("Created: {0} ({1:N1} MB)" -f $Portable.FullName, ($Portable.Length / 1MB))
