$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Frontend = Join-Path $Root 'frontend_v2'
$Backend = Join-Path $Root 'backend'
$BuildRoot = Join-Path $Root '.build-exe'
$Venv = Join-Path $Root '.venv'
$Python = Join-Path $Venv 'Scripts\python.exe'
$NodeCommand = Get-Command 'node.exe' -ErrorAction SilentlyContinue
$FfmpegCommand = Get-Command 'ffmpeg.exe' -ErrorAction SilentlyContinue
$FfprobeCommand = Get-Command 'ffprobe.exe' -ErrorAction SilentlyContinue

if (-not (Test-Path -LiteralPath $Python)) {
    $BasePython = Get-Command 'python.exe' -ErrorAction SilentlyContinue
    if (-not $BasePython) { throw 'Python 3.11 or newer is required to build Laxis.exe.' }
    & $BasePython.Source -m venv $Venv
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the build virtual environment.' }
}
if (-not $NodeCommand) { throw 'Node.js 20 or newer (including node.exe) is required to build the desktop app.' }
if (-not $FfmpegCommand -or -not $FfprobeCommand) { throw 'FFmpeg and FFprobe are required to build the self-contained audio pipeline.' }
$Ffmpeg = (Resolve-Path -LiteralPath $FfmpegCommand.Source).Path
$Ffprobe = (Resolve-Path -LiteralPath $FfprobeCommand.Source).Path

& $Python -m pip install -r (Join-Path $Root 'requirements-launcher.txt') -r (Join-Path $Backend 'requirements.txt')
if ($LASTEXITCODE -ne 0) { throw 'Could not install build requirements. Install the packages from requirements-launcher.txt and backend/requirements.txt, then retry.' }

Push-Location $Frontend
try {
    if (-not (Test-Path -LiteralPath (Join-Path $Frontend 'node_modules'))) {
        & npm ci
        if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
    }
    $env:NEXT_PUBLIC_API_BASE_URL = 'http://localhost:8000'
    & npm run build
    if ($LASTEXITCODE -ne 0) {
        Write-Host 'Next.js build stopped once; retrying after its startup/security advisory.'
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw 'Next.js production build failed twice. Review the error above, then rerun this script.' }
    }
} finally {
    Remove-Item Env:\NEXT_PUBLIC_API_BASE_URL -ErrorAction SilentlyContinue
    Pop-Location
}

$Standalone = Join-Path $Frontend '.next\standalone'
if (-not (Test-Path -LiteralPath (Join-Path $Standalone 'server.js'))) {
    throw "Next.js standalone output is missing at $Standalone."
}
$StandaloneNext = Join-Path $Standalone '.next'
New-Item -ItemType Directory -Path $StandaloneNext -Force | Out-Null
$StaticTarget = Join-Path $StandaloneNext 'static'
if (Test-Path -LiteralPath $StaticTarget) { Remove-Item -LiteralPath $StaticTarget -Recurse -Force }
Copy-Item -LiteralPath (Join-Path $Frontend '.next\static') -Destination $StaticTarget -Recurse -Force
$PublicDir = Join-Path $Frontend 'public'
if (Test-Path -LiteralPath $PublicDir) {
    $PublicTarget = Join-Path $Standalone 'public'
    if (Test-Path -LiteralPath $PublicTarget) { Remove-Item -LiteralPath $PublicTarget -Recurse -Force }
    Copy-Item -LiteralPath $PublicDir -Destination $PublicTarget -Recurse -Force
}

New-Item -ItemType Directory -Path $BuildRoot -Force | Out-Null
$BackendDist = Join-Path $BuildRoot 'backend-dist'
$BackendWork = Join-Path $BuildRoot 'backend-work'
Push-Location $Backend
try {
    & $Python -m PyInstaller --noconfirm --clean --onefile --name backend-service --distpath $BackendDist --workpath $BackendWork main.py
    if ($LASTEXITCODE -ne 0) { throw 'PyInstaller could not create the backend service.' }
} finally { Pop-Location }
$BackendExe = Join-Path $BackendDist 'backend-service.exe'
if (-not (Test-Path -LiteralPath $BackendExe)) { throw 'The backend executable was not created.' }

$Dist = Join-Path $BuildRoot 'dist'
$Work = Join-Path $BuildRoot 'launcher-work'
& $Python -m PyInstaller --noconfirm --clean --onefile --windowed --name Laxis `
    --distpath $Dist --workpath $Work `
    --add-data "$BackendExe;backend" `
    --add-data "$Standalone;frontend" `
    --add-binary "$($NodeCommand.Source);runtime" `
    --add-binary "$Ffmpeg;runtime" `
    --add-binary "$Ffprobe;runtime" `
    --collect-all webview --hidden-import webview.platforms.edgechromium `
    (Join-Path $Root 'launcher.py')
if ($LASTEXITCODE -ne 0) { throw 'PyInstaller could not create the desktop launcher.' }

$BuiltExe = Join-Path $Dist 'Laxis.exe'
if (-not (Test-Path -LiteralPath $BuiltExe)) { throw 'Laxis.exe was not created.' }
Copy-Item -LiteralPath $BuiltExe -Destination (Join-Path $Root 'Laxis.exe') -Force
Write-Host "Created $Root\Laxis.exe"
Write-Host 'Place a .env file beside Laxis.exe with GROQ_API_KEY before launching.'
