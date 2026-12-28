"""Custom PyInstaller hook for onnxruntime: CPU-only binaries.

faster-whisper only uses onnxruntime on CPU for the Silero VAD model. Excluding
onnxruntime_providers_cuda.dll (~200 MB) and the TensorRT provider keeps the
bundle small; PyInstaller's default hook collects every binary in onnxruntime/capi.
"""

from __future__ import annotations

from pathlib import Path

from PyInstaller.utils.hooks import collect_dynamic_libs

_KEEP_DLLS = {"onnxruntime.dll", "onnxruntime_providers_shared.dll"}

binaries = []
for source, dest in collect_dynamic_libs("onnxruntime"):
    name = Path(source).name.lower()
    if name.endswith(".pyd") or name in _KEEP_DLLS:
        binaries.append((source, dest))
