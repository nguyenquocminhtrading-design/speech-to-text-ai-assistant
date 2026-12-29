$ErrorActionPreference = 'Stop'
$Desktop = Split-Path -Parent $MyInvocation.MyCommand.Path
$VendorDir = Join-Path $Desktop 'vendor\ffmpeg'
New-Item -ItemType Directory -Path $VendorDir -Force | Out-Null

foreach ($tool in @('ffmpeg.exe', 'ffprobe.exe')) {
    $cmd = Get-Command $tool -ErrorAction Stop
    $sourcePath = $cmd.Source
    $item = Get-Item -LiteralPath $sourcePath -ErrorAction Stop
    if ($item.LinkType -and $item.Target) {
        $target = if ($item.Target -is [array]) { $item.Target[0] } else { $item.Target }
        if ($target -and (Test-Path -LiteralPath $target)) {
            $sourcePath = $target
        }
    }
    $destPath = Join-Path $VendorDir $tool
    Copy-Item -LiteralPath $sourcePath -Destination $destPath -Force
    $copied = Get-Item -LiteralPath $destPath -ErrorAction Stop
    if ($copied.Length -le 0) {
        throw "Copied $tool is empty: $destPath"
    }
    Write-Host ("Bundled {0} ({1:N1} MB) -> {2}" -f $tool, ($copied.Length / 1MB), $destPath)
}
