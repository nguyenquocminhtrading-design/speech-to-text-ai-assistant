<#
.SYNOPSIS
  Build stt-worker.exe with PyInstaller.

.DESCRIPTION
  Default: onefile build -> stt-worker\dist\stt-worker.exe (CPU + Zipformer + faster-whisper;
  CUDA DLLs are NOT bundled, so GPU works only if cuBLAS/cuDNN are discoverable on the host).
  -IncludeCuda: bundle nvidia cuBLAS/cuDNN/NVRTC DLLs (GPU pack, adds ~1.8 GB).
  -Mode onedir: directory bundle -> stt-worker\dist\stt-worker\stt-worker.exe (faster startup,
  use as fallback if onefile is too large/slow or fails).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File stt-worker\build.ps1
  powershell -ExecutionPolicy Bypass -File stt-worker\build.ps1 -Mode onedir
  powershell -ExecutionPolicy Bypass -File stt-worker\build.ps1 -IncludeCuda
#>
param(
    [ValidateSet("onefile", "onedir")]
    [string]$Mode = "onefile",
    [string]$Python = "python",
    [switch]$IncludeCuda,
    [string]$DistDir = "",
    [string]$WorkDir = ""
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $DistDir) { $DistDir = Join-Path $ScriptDir "dist" }
if (-not $WorkDir) { $WorkDir = Join-Path $ScriptDir "build" }
$Entry = Join-Path $ScriptDir "worker.py"

Write-Host "[build] Python: $Python"
& $Python -c "import sys, PyInstaller, faster_whisper, ctranslate2, sherpa_onnx, soundfile, numpy; print('python', sys.version.split()[0], 'pyinstaller', PyInstaller.__version__)"
if ($LASTEXITCODE -ne 0) {
    throw "Missing build/runtime dependencies. Run: $Python -m pip install -r stt-worker/requirements.txt pyinstaller"
}

$hooksDir = Join-Path $ScriptDir "pyinstaller-hooks"
$pyiArgs = @(
    "-m", "PyInstaller",
    "--noconfirm",
    "--clean",
    "--name", "stt-worker",
    "--paths", $ScriptDir,
    "--additional-hooks-dir", $hooksDir,
    "--distpath", $DistDir,
    "--workpath", $WorkDir,
    "--specpath", $WorkDir,
    "--console",
    "--hidden-import", "config",
    "--hidden-import", "model_manager",
    "--hidden-import", "providers",
    "--hidden-import", "providers.base",
    "--hidden-import", "providers.faster_whisper_gpu",
    "--hidden-import", "providers.sherpa_zipformer",
    "--hidden-import", "faster_whisper",
    "--hidden-import", "faster_whisper.transcribe",
    "--hidden-import", "faster_whisper.vad",
    "--hidden-import", "faster_whisper.audio",
    "--hidden-import", "faster_whisper.tokenizer",
    "--hidden-import", "faster_whisper.feature_extractor",
    "--hidden-import", "ctranslate2",
    "--hidden-import", "ctranslate2._ext",
    "--hidden-import", "sherpa_onnx",
    "--hidden-import", "sherpa_onnx.lib._sherpa_onnx",
    "--collect-data", "faster_whisper",
    "--collect-binaries", "ctranslate2",
    "--collect-binaries", "sherpa_onnx",
    "--hidden-import", "soundfile",
    "--hidden-import", "av",
    "--hidden-import", "tokenizers",
    "--hidden-import", "huggingface_hub",
    "--hidden-import", "tqdm"
)

# Keep the bundle small: the worker only needs numpy + faster-whisper + sherpa-onnx.
# Optional heavy packages pulled by transitive/optional imports (e.g. huggingface_hub
# -> gradio -> diffusers -> torchvision) are excluded explicitly.
$excludeModules = @(
    "torch", "torchvision", "torchaudio", "torchtext", "functorch",
    "transformers", "accelerate", "datasets", "diffusers", "safetensors",
    "tensorflow", "keras", "tf_keras", "tensorboard", "tensorboardX", "ml_dtypes",
    "sklearn", "scipy", "pandas", "matplotlib", "seaborn", "statsmodels",
    "PIL", "cv2", "pygame", "tkinter", "PyQt5", "PyQt6", "wx",
    "IPython", "jupyter", "notebook", "nbformat", "sympy", "gradio", "spacy", "thinc",
    "numba", "llvmlite", "pyarrow", "h5py", "xarray", "altair", "librosa",
    "optimum", "onnx", "accelerate", "pytest", "sphinx"
)
foreach ($module in $excludeModules) {
    $pyiArgs += @("--exclude-module", $module)
}

if ($Mode -eq "onefile") {
    $pyiArgs += "--onefile"
} else {
    $pyiArgs += "--onedir"
}

if ($IncludeCuda) {
    $site = & $Python -c "import sysconfig; print(sysconfig.get_paths()['purelib'])"
    $nvidiaRoot = Join-Path $site "nvidia"
    if (-not (Test-Path $nvidiaRoot)) {
        throw "nvidia CUDA wheels not found at $nvidiaRoot; run: $Python -m pip install -r stt-worker/requirements-gpu.txt"
    }
    Get-ChildItem $nvidiaRoot -Directory | ForEach-Object {
        $binDir = Join-Path $_.FullName "bin"
        if (Test-Path $binDir) {
            $dest = "nvidia/$($_.Name)/bin"
            $pyiArgs += @("--add-binary", "$binDir;$dest")
        }
    }
}

$pyiArgs += $Entry
Write-Host "[build] mode=$Mode includeCuda=$IncludeCuda dist=$DistDir"
& $Python @pyiArgs
if ($LASTEXITCODE -ne 0) {
    throw "PyInstaller build failed with exit code $LASTEXITCODE"
}

if ($Mode -eq "onefile") {
    $exe = Join-Path $DistDir "stt-worker.exe"
} else {
    $exe = Join-Path (Join-Path $DistDir "stt-worker") "stt-worker.exe"
}
if (-not (Test-Path $exe)) {
    throw "Expected executable not found: $exe"
}
$sizeMb = [math]::Round((Get-Item $exe).Length / 1MB, 1)
Write-Host "[build] OK: $exe ($sizeMb MB)"
if ($Mode -eq "onedir") {
    $bundleDir = Split-Path -Parent $exe
    $totalBytes = (Get-ChildItem $bundleDir -Recurse -File | Measure-Object -Property Length -Sum).Sum
    Write-Host ("[build] onedir total size: {0} MB" -f [math]::Round($totalBytes / 1MB, 1))
}
