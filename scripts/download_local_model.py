"""Download local STT models for offline fallback.

Examples:
  python scripts/download_local_model.py --provider zipformer
  python scripts/download_local_model.py --provider faster-whisper --model small
  python scripts/download_local_model.py --provider all --model base
"""

from __future__ import annotations

import argparse
import os
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_ZIPFORMER_MODEL = "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09"
ZIPFORMER_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
    "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09.tar.bz2"
)
ZIPFORMER_FILES = (
    "encoder.int8.onnx",
    "decoder.onnx",
    "joiner.int8.onnx",
    "tokens.txt",
)


def _models_root() -> Path:
    root = os.getenv("LAXIS_DATA_DIR")
    return (
        (Path(root) / "models")
        if root
        else (PROJECT_ROOT / "backend" / "data" / "models")
    )


def download_zipformer(target_dir: Path) -> Path:
    model_dir = target_dir / DEFAULT_ZIPFORMER_MODEL
    if all((model_dir / name).is_file() for name in ZIPFORMER_FILES):
        print(f"Zipformer already present: {model_dir}")
        return model_dir
    target_dir.mkdir(parents=True, exist_ok=True)
    archive = target_dir / f"{DEFAULT_ZIPFORMER_MODEL}.tar.bz2"
    print(f"Downloading {ZIPFORMER_URL} ...")
    req = urllib.request.Request(
        ZIPFORMER_URL, headers={"User-Agent": "laxis-model-downloader/1.0"}
    )
    with urllib.request.urlopen(req, timeout=120) as resp, archive.open("wb") as out:
        total = 0
        while True:
            chunk = resp.read(1024 * 256)
            if not chunk:
                break
            out.write(chunk)
            total += len(chunk)
    print(f"Downloaded {total / (1024 * 1024):.1f} MB -> {archive}")
    with tarfile.open(archive, "r:bz2") as tar:
        try:
            tar.extractall(path=target_dir, filter="data")
        except TypeError:
            tar.extractall(path=target_dir)
    archive.unlink(missing_ok=True)
    missing = [n for n in ZIPFORMER_FILES if not (model_dir / n).is_file()]
    if missing:
        raise RuntimeError(f"Zipformer archive extracted but missing: {missing}")
    size = sum((model_dir / n).stat().st_size for n in ZIPFORMER_FILES)
    print(f"Zipformer ready: {model_dir} ({size / (1024 * 1024):.1f} MB)")
    return model_dir


def download_faster_whisper(model: str, target_dir: Path | None) -> Path:
    try:
        from huggingface_hub import snapshot_download
    except Exception as exc:  # pragma: no cover - env dependent
        raise SystemExit(
            "huggingface_hub is required: pip install huggingface_hub"
        ) from exc
    repo_id = model if "/" in model else f"Systran/faster-whisper-{model}"
    kwargs = {
        "repo_id": repo_id,
        "allow_patterns": ["*.bin", "*.json", "*.txt", "*.md"],
    }
    if target_dir is not None:
        target_dir = target_dir / f"faster-whisper-{model}"
        target_dir.mkdir(parents=True, exist_ok=True)
        kwargs["local_dir"] = str(target_dir)
    print(f"Downloading {repo_id} ...")
    local_path = snapshot_download(**kwargs)
    path = Path(local_path)
    size = sum(p.stat().st_size for p in path.rglob("*") if p.is_file())
    print(f"faster-whisper ready: {path} ({size / (1024 * 1024):.1f} MB)")
    if target_dir is not None:
        print(
            f"Set LOCAL_WHISPER_MODEL={model} and LOCAL_WHISPER_MODEL_DIR={target_dir.parent}"
        )
    return path


def main() -> int:
    parser = argparse.ArgumentParser(description="Download local STT models")
    parser.add_argument(
        "--provider",
        choices=["zipformer", "faster-whisper", "all"],
        default="zipformer",
    )
    parser.add_argument(
        "--model", default="small", help="faster-whisper model: base/small/medium"
    )
    parser.add_argument("--model-dir", default="", help="override model directory")
    args = parser.parse_args()
    root = Path(args.model_dir) if args.model_dir else _models_root()
    if args.provider in {"zipformer", "all"}:
        download_zipformer(root)
    if args.provider in {"faster-whisper", "all"}:
        # Keep the default HF cache when --model-dir is not explicitly given so cached models are reused.
        download_faster_whisper(
            args.model, Path(args.model_dir) if args.model_dir else None
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
